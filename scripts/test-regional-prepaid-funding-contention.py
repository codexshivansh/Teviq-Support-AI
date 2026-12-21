"""Verify the regional lot lock against a signed adjustment in PostgreSQL."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import os
import subprocess
import tempfile
from time import monotonic, sleep


MIGRATIONS = Path(__file__).resolve().parents[1] / 'supabase' / 'migrations'
BIN = Path(os.environ.get('TEVIQ_PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))


def command(executable, *args):
    result = subprocess.run([str(BIN / executable), *args], text=True, capture_output=True, timeout=20)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


with tempfile.TemporaryDirectory(prefix='teviq-test-regional-funding-', dir='/tmp') as directory:
    data = str(Path(directory) / 'db')
    port = '55471'
    command('initdb', '-D', data, '-A', 'trust', '--no-instructions')
    command('pg_ctl', '-D', data, '-l', str(Path(directory) / 'server.log'), '-o',
            f"-k {directory} -p {port} -F -c listen_addresses=''", '-w', 'start')
    psql = ('-XqAt', '-h', directory, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1')
    try:
        def sql(query):
            return command('psql', *psql, '-c', query)

        # The isolated fixture provides just the workspace currency binding.
        # The order, evidence and lock routines below are the actual migrations.
        sql("""
          create role anon; create role authenticated; create role service_role;
          create schema teviq_billing_private;
          create table teviq_billing_private.regional_credit_contract_reservations (
            brand_id text primary key, currency text not null
          );
          insert into teviq_billing_private.regional_credit_contract_reservations
          values ('regional-lot-qa','USD');
        """)
        for version in ('20261221144144', '20261221144737', '20261221145232', '20261221151805', '20261221155629'):
            sql(next(MIGRATIONS.glob(version + '_*.sql')).read_text())
        order_id = 'be000000-0000-4000-8000-000000000001'
        sql(f"""
          insert into teviq_billing_private.regional_prepaid_orders
          values ('{order_id}','regional-lot-qa','order_FundingNative','credit-recharge-usd-v1','USD',
            1253133,500,0,500,'fixture-native');
          insert into teviq_billing_private.regional_prepaid_checkout_windows
          values ('{order_id}','user_FundingNative','paid', now()-interval '1 minute', now()-interval '10 seconds');
          select public.record_verified_regional_prepaid_capture(
            'regional-lot-qa','order_FundingNative','pay_FundingNative','USD',500,'evt_funding_native',
            repeat('a',64),floor(extract(epoch from now()))::bigint-40,floor(extract(epoch from now()))::bigint-35
          );
        """)
        assert sql(f"""select public.post_verified_regional_prepaid_capture('{order_id}','regional-lot-qa',
          'order_FundingNative','pay_FundingNative','credit-recharge-usd-v1','USD',500)""") == 'posted'
        inspect = ("select teviq_billing_private.lock_regional_prepaid_funding_lot"
                   f"('regional-lot-qa','USD','{order_id}');")
        assert sql(inspect) == '1253133'
        assert sql('begin isolation level repeatable read; ' + inspect + ' rollback;') == ''

        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as writer:
            writer.stdin.write("""begin;
              select public.record_signed_regional_prepaid_adjustment(
                'regional-lot-qa','order_FundingNative','pay_FundingNative','USD',500,
                'evt_funding_adjustment','refund.processed','rfnd_FundingNative',1,repeat('b',64)
              );
            """)
            writer.stdin.flush()
            assert writer.stdout.readline().strip() == 'recorded'
            with ThreadPoolExecutor(1) as pool:
                inspection = pool.submit(sql, "set application_name='regional-funding-lock'; " + inspect)
                try:
                    deadline = monotonic() + 5
                    while sql("""select exists(select from pg_stat_activity
                      where application_name='regional-funding-lock' and wait_event_type='Lock')""") != 't':
                        assert monotonic() < deadline and not inspection.done(), 'Expected the lot to wait for the adjustment'
                        sleep(.03)
                finally:
                    _, stderr = writer.communicate('commit;\n', timeout=5)
                    assert writer.returncode == 0, stderr
                assert inspection.result(timeout=5) == '', 'The lot ignored the adjustment committed during the wait'
        assert sql('select count(*) from teviq_billing_private.regional_prepaid_credits') == '1'
        print('PASS regional prepaid lot locks against signed adjustments, refuses fixed snapshots and preserves posted credit')
    finally:
        command('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
