"""Verify that regional execution evidence cannot ignore a concurrent disconnect."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import subprocess
import tempfile
from time import monotonic, sleep


MIGRATIONS = Path(__file__).resolve().parents[1] / 'supabase' / 'migrations'
BIN = Path(os.environ.get('TEVIQ_PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))


def command(executable, *args, timeout=20):
    result = subprocess.run([str(BIN / executable), *args], capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


with tempfile.TemporaryDirectory(prefix='teviq-meta-execution-', dir='/tmp') as directory:
    data = str(Path(directory) / 'db')
    port = '55472'
    command('initdb', '-D', data, '-A', 'trust', '--no-instructions', '--no-sync', timeout=60)
    command('pg_ctl', '-D', data, '-l', str(Path(directory) / 'server.log'), '-o',
            f"-k {directory} -p {port} -F -c listen_addresses=''", '-w', 'start')
    psql = ('-XqAt', '-h', directory, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1')
    try:
        def sql(query):
            return command('psql', *psql, '-c', query)

        sql("""
          create role anon; create role authenticated; create role service_role;
          create table public.brands(id text primary key, is_active boolean not null default true);
          create schema teviq_billing_private;
        """)
        for version in ('0024', '0026', '0028', '0030'):
            sql(next(MIGRATIONS.glob(version + '_*.sql')).read_text())
        # The same column added by the chat attribution migration. That
        # migration also depends on unrelated legacy ledger fixtures.
        sql("alter table public.channel_message_inbox add column reply_operation_id uuid default gen_random_uuid()")
        sql(next(MIGRATIONS.glob('20261221164324_*.sql')).read_text())
        worker = '156bcdab-0000-4000-8000-000000000001'
        operation = '156bcdab-0000-4000-8000-000000000002'
        sql(f"""
          insert into public.brands values ('regional-meta-race');
          insert into public.whatsapp_connections(phone_number_id,brand_id,access_token_encrypted)
          values ('regional-meta-phone','regional-meta-race','fixture');
          insert into public.channel_message_inbox(
            channel,account_id,message_id,brand_id,customer_id,message,event_at,status,
            worker_id,reply_operation_id,lease_until
          )
          values ('whatsapp','regional-meta-phone','fixture-message','regional-meta-race','fixture-customer',
            'fixture',now(),'processing','{worker}','{operation}',now()+interval '4 minutes');
        """)
        inspect = ("select teviq_billing_private.resolve_regional_meta_execution_evidence"
                   f"('regional-meta-race','whatsapp',1,'{worker}','{operation}');")
        assert sql(inspect)
        assert sql('begin isolation level repeatable read; ' + inspect + ' rollback;') == ''

        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as writer:
            # Exercise a legacy direct connection update that does not take the
            # workspace lock. The evidence reader must wait on the account row.
            writer.stdin.write("""begin;
              update public.whatsapp_connections set is_active=false where phone_number_id='regional-meta-phone';
              select 'disconnected';
            """)
            writer.stdin.flush()
            assert writer.stdout.readline().strip() == 'disconnected'
            with ThreadPoolExecutor(1) as pool:
                inspection = pool.submit(sql, "set application_name='regional-meta-proof'; " + inspect)
                try:
                    deadline = monotonic() + 5
                    while sql("""select exists(select from pg_stat_activity
                      where application_name='regional-meta-proof' and wait_event_type='Lock')""") != 't':
                        assert monotonic() < deadline and not inspection.done(), 'Expected execution evidence to wait'
                        sleep(.03)
                finally:
                    _, stderr = writer.communicate('commit;\n', timeout=5)
                    assert writer.returncode == 0, stderr
                assert inspection.result(timeout=5) == '', 'Evidence ignored the committed connection revocation'
        assert sql('select status from public.channel_message_inbox') == 'processing'
        print('PASS regional Meta execution evidence waits on disconnect and preserves the existing lease')

        sql("update public.whatsapp_connections set is_active=true where phone_number_id='regional-meta-phone'; "
            "select public.set_conversation_handoff('regional-meta-race','whatsapp','fixture-customer','operator',false)")
        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as writer:
            writer.stdin.write("begin; update public.conversation_handoffs set paused=true; select 'pending';\n")
            writer.stdin.flush()
            assert writer.stdout.readline().strip() == 'pending'
            try:
                assert sql(inspect) == '', 'Evidence cannot wait on a legacy handoff while holding its workspace lock'
            finally:
                _, stderr = writer.communicate('commit;\n', timeout=5)
                assert writer.returncode == 0, stderr
        assert sql(inspect) == ''
        print('PASS regional Meta execution evidence declines a legacy handoff race without deadlock')
    finally:
        command('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
