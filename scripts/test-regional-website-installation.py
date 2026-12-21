"""Verify Website installation and one-shot bootstrap with a disposable PostgreSQL."""

from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import tempfile
from time import monotonic, sleep


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / 'supabase' / 'migrations'
BIN = Path(os.environ.get('TEVIQ_PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
parser = ArgumentParser()
modes = parser.add_mutually_exclusive_group()
modes.add_argument('--operation', action='store_true', help='verify private v3 operation binding and actual support erasure')
modes.add_argument('--cleanup', action='store_true', help='verify the existing Website cleanup and retained issuer replay fences')
args = parser.parse_args()


def command(program, *args, source=None, timeout=25):
    return subprocess.run(
        [str(BIN / program), *args], input=source, capture_output=True, check=True, text=True, timeout=timeout
    ).stdout.strip()


with tempfile.TemporaryDirectory(prefix='teviq-website-installation-', dir='/tmp') as directory:
    data = str(Path(directory) / 'db')
    port = '55475'
    command('initdb', '-D', data, '-A', 'trust', '--no-instructions', '--no-sync', timeout=60)
    command('pg_ctl', '-D', data, '-l', str(Path(directory) / 'server.log'), '-o',
            f"-k {directory} -p {port} -F -c listen_addresses=''", '-w', 'start')
    psql = ('-XqAt', '-h', directory, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1')

    def sql(source):
        return command('psql', *psql, source=source)

    try:
        sql("""create role anon; create role authenticated; create role service_role;
          create schema teviq_billing_private;
          create table public.brands(id text primary key, is_active boolean not null);""")
        owners = next(MIGRATIONS.glob('0042_*.sql')).read_text()
        sql(owners.split('create function', 1)[0])
        sql(next(MIGRATIONS.glob('20261221175333_*.sql')).read_text())
        if args.operation or args.cleanup:
            sql('\n'.join(
                f'create table public.{table}(brand_id text,customer_id text);'
                for table in ('chat_logs','conversation_states','leads','return_requests')
            ))
            for version in ('0028','0029','0030','0032','20261218194000','20261218195000','20261220203000','20261221180641'):
                sql(next(MIGRATIONS.glob(version + '_*.sql')).read_text())
            if args.cleanup:
                sql(next(MIGRATIONS.glob('20261221182017_*.sql')).read_text())
                sql((ROOT / 'scripts' / 'test-regional-website-cleanup.sql').read_text())
                locked = "proof_digest=decode(repeat('01',32),'hex')"
                retry_proof = "proof_digest=decode(repeat('02',32),'hex')"
                purge = "set role service_role; select public.purge_expired_widget_chat_operations();"
                with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as held:
                    try:
                        held.stdin.write("begin;\nselect true from teviq_billing_private.regional_website_bootstrap_proofs"
                                        f" where {locked} for update;\n")
                        held.stdin.flush()
                        assert held.stdout.readline().strip() == 't'
                        assert sql(purge) == '3'
                        assert sql(f"select session_fingerprint is not null from "
                                   f"teviq_billing_private.regional_website_bootstrap_proofs where {locked}") == 't'
                        assert sql(f"select session_fingerprint is null and session_fingerprint_expired_at>=expires_at "
                                   f"from teviq_billing_private.regional_website_bootstrap_proofs where {retry_proof}") == 't'
                    finally:
                        _, stderr = held.communicate('commit;\n', timeout=5)
                        assert held.returncode == 0, stderr
                assert sql(purge) == '0'
                assert sql(f"select session_fingerprint is null and session_fingerprint_expired_at>=expires_at "
                           f"from teviq_billing_private.regional_website_bootstrap_proofs where {locked}") == 't'
                assert sql("""select jsonb_build_array(
                  (select count(*) from teviq_billing_private.widget_chat_operations),
                  (select count(*) from teviq_billing_private.regional_website_widget_operations),
                  (select count(*) from teviq_billing_private.erased_widget_sessions),
                  (select count(*) from teviq_billing_private.regional_website_bootstrap_proofs),
                  (select count(*) from teviq_billing_private.regional_website_bootstrap_proofs
                     where session_fingerprint is not null and expires_at>clock_timestamp())
                )""") == '[2, 1, 1, 4, 1]'
                assert sql("""select teviq_billing_private.record_verified_regional_website_bootstrap(
                  'site-a','ea000000-0000-4000-8000-000000000001',1,'https://shop.example.test','issuer.v1',
                  'ea000000-0000-4000-8000-000000000011',clock_timestamp()+interval '2 minutes',
                  decode(repeat('ab',32),'hex'),decode(repeat('05',32),'hex'))""") == 'proof_conflict'
                assert sql("""select teviq_billing_private.record_verified_regional_website_bootstrap(
                  'site-a','ea000000-0000-4000-8000-000000000001',1,'https://shop.example.test','issuer.v1',
                  gen_random_uuid(),clock_timestamp()+interval '2 minutes',
                  decode(repeat('ab',32),'hex'),decode(repeat('02',32),'hex'))""") == 'proof_conflict'
                for digest, expected in (('01', 'f'), ('02', 'f'), ('03', 't')):
                    assert sql(f"""select teviq_billing_private.consume_regional_website_bootstrap(
                      'site-a','ea000000-0000-4000-8000-000000000001',1,'https://shop.example.test',
                      decode(repeat('ab',32),'hex'),decode(repeat('{digest}',32),'hex')) is not null""") == expected
                assert sql("""select response->>'reply' from teviq_billing_private.widget_chat_operations
                  where customer_id='widget_ea000000-0000-4000-8000-000000000024'""") == 'keep'
                print('PASS existing Website cleanup, active operations, concurrent proof locks and retained replay denial')
                raise SystemExit(0)
            sql((ROOT / 'scripts' / 'test-regional-website-session-operation.sql').read_text())
            consume = """select teviq_billing_private.bind_regional_website_widget_operation(
              'site-a','ea000000-0000-4000-8000-000000000001',2,'https://shop.example.test',3,
              decode(repeat('ab',32),'hex'),'widget_ea000000-0000-4000-8000-000000000001',
              (select expires_at from public.website_test_session),
              'ea000000-0000-4000-8000-000000000003',repeat('9',64),decode(repeat('05',32),'hex')
            )->>'state';"""
            winner, loser = 'started', 'unavailable'
        else:
            sql((ROOT / 'scripts' / 'test-regional-website-installation.sql').read_text())
            consume = """select teviq_billing_private.consume_regional_website_bootstrap(
              'site-a','ea000000-0000-4000-8000-000000000001',4,'https://shop.example.test',
              decode(repeat('ab',32),'hex'),decode(repeat('05',32),'hex')) is not null;"""
            winner, loser = 't', 'f'
        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as first:
            first.stdin.write('begin;\n' + consume + '\n')
            first.stdin.flush()
            with ThreadPoolExecutor(1) as pool:
                try:
                    assert first.stdout.readline().strip() == winner
                    contender = pool.submit(sql, "set application_name='website-bootstrap-contender';\n" + consume)
                    deadline = monotonic() + 8
                    while sql("""select exists(select from pg_stat_activity
                      where application_name='website-bootstrap-contender' and wait_event_type='Lock')""") != 't':
                        assert monotonic() < deadline and not contender.done(), 'Expected contention on one bootstrap proof'
                        sleep(.03)
                finally:
                    _, stderr = first.communicate('commit;\n', timeout=5)
                    assert first.returncode == 0, stderr
                assert contender.result(timeout=8) == loser
        if args.operation:
            assert sql("""select count(*) from teviq_billing_private.regional_website_widget_operations""") == '1'
            assert sql("""select public.erase_customer_support_records(
              'site-a','widget_ea000000-0000-4000-8000-000000000001',true)->>'widget_chat_operations';""") == '1'
            assert sql("""select count(*) from teviq_billing_private.regional_website_widget_operations""") == '0'
            assert sql(consume) == 'erased'
            print('PASS private Website operation binding, preserved legacy replay, concurrent proof use and support erasure')
        else:
            print('PASS private Website installation and bootstrap scope, expiry, revocation, and exactly one concurrent consumer')
    except subprocess.CalledProcessError as error:
        raise RuntimeError(error.stderr) from error
    finally:
        command('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
