"""Run two real regional admissions against one shared original-currency cap."""

from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import re
import os
import subprocess
import tempfile
from time import monotonic, sleep


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / 'supabase' / 'migrations'
BIN = Path(os.environ.get('TEVIQ_PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))
parser = ArgumentParser()
modes = parser.add_mutually_exclusive_group()
modes.add_argument('--settlement', action='store_true', help='run only the native regional receipt settlement fixture')
modes.add_argument('--paid-included', action='store_true', help='run the active paid included-only database fixtures')
modes.add_argument('--paid-included-settlement', action='store_true', help='run the native included receipt settlement fixture')
modes.add_argument('--reply-delivery', action='store_true', help='run the native settled regional Meta reply fixture')
args = parser.parse_args()


def command(executable, *args, source=None, timeout=25):
    result = subprocess.run([str(BIN / executable), *args], input=source, text=True, capture_output=True, timeout=timeout)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


with tempfile.TemporaryDirectory(prefix='teviq-meta-admission-', dir='/tmp') as directory:
    data = str(Path(directory) / 'db')
    port = '55475'
    command('initdb', '-D', data, '-A', 'trust', '--no-instructions', '--no-sync', timeout=60)
    command('pg_ctl', '-D', data, '-l', str(Path(directory) / 'server.log'), '-o',
            f"-k {directory} -p {port} -F -c listen_addresses=''", '-w', 'start')
    psql = ('-XqAt', '-h', directory, '-p', port, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1')
    try:
        def sql(source):
            return command('psql', *psql, source=source)

        def migration(version):
            return next(MIGRATIONS.glob(version + '_*.sql')).read_text()

        sql("""create role anon; create role authenticated; create role service_role;
          create table public.brands(id text primary key, is_active boolean not null default true,
            brand_name text not null, brand_category text not null, support_language text not null);""")
        # Reuse the real legacy subscription and evidence schema loaded by the
        # lifecycle test. Optional platform/team tables beyond role resolution
        # are unrelated to this native fixture.
        baseline = (ROOT / 'scripts' / 'test-subscription-lifecycle.js').read_text()
        beginning = baseline.split('for(const name of [')[1].split('20261207193544_verified_business_trial_lifetime_guard.sql')[0]
        setup = [(MIGRATIONS / name).read_text() for name in re.findall(r"'([0-9][^']+\.sql)'", beginning)]
        setup += [migration(version) for version in ('20261207193544', '0076', '0024', '0026', '0028', '0030')]
        setup.append('alter table public.client_workspace_owners add column provisioned_by_user_id text;')
        team = migration('20261218162622')
        setup.append(team.split('create function public.list_workspace_team_access')[0])
        setup.append("alter table public.channel_message_inbox add column reply_operation_id uuid default gen_random_uuid();")
        setup += [migration(version) for version in (
            '20261221134500','20261221135500','20261221142000','20261221142500',
            '20261221144144','20261221144737','20261221145232','20261221145646',
            '20261221150223','20261221150727','20261221151245','20261221151805',
            '20261221152323','20261221152928','20261221154310','20261221154712',
            '20261221155629','20261221160224','20261221163345','20261221164318',
            '20261221164324','20261221165346','20261221165612'
        )]
        setup += [
            migration('0072').split('-- Preserve the temporary daily cap', 1)[0],
            migration('20261220175000').split('alter table public.ai_usage_funding_corrections')[0],
            migration('20261220200000').split('-- Older queued messages')[0]
        ]
        setup += [migration(version) for version in (
            '20261217184200','20261221170220','20261221170905','20261221171832',
            '20261221172125','20261221172356','20261221172914'
        )]
        if args.settlement or args.paid_included_settlement or args.reply_delivery:
            setup.append(migration('20261221173002'))
        if args.reply_delivery:
            platform = team[team.index('create table public.platform_team_members'):].split(
                'create function public.list_platform_team_workspace_scopes', 1)[0]
            setup.append(platform)
            setup += [migration(version) for version in (
                '0029','20261219231300','20261219232200','20261220020135','20261221174004'
            )]
        sql('\n'.join(setup))
        sql((ROOT / 'scripts' / 'test-regional-meta-admission-contention.sql').read_text())
        if args.settlement:
            sql((ROOT / 'scripts' / 'test-regional-sealed-groq-settlement.sql').read_text())
            print('PASS regional Groq receipt settlement: exact split, verified zero, unknown and adjustment holds, replay')
            raise SystemExit(0)

        if args.paid_included_settlement:
            sql((ROOT / 'scripts' / 'test-regional-paid-included-settlement.sql').read_text())
            print('PASS included settlement: exact actual usage, verified zero, late evidence and preserved unknown holds')
            raise SystemExit(0)

        if args.reply_delivery:
            sql((ROOT / 'scripts' / 'test-regional-meta-reply-delivery.sql').read_text())
            reserve = (
                "select teviq_billing_private.admit_regional_meta_prepaid_grace("
                "'beef0000-0000-4000-8000-000000000002','regional-admission-native','USD','instagram',"
                "'fixture',1000,20000,2,'beef0000-0000-4000-8000-000000000012','beef0000-0000-4000-8000-000000000022');"
            )
            competing_ready = (
                "set application_name='regional-reply-contender';"
                "select public.transition_channel_message(2,'beef0000-0000-4000-8000-000000000012','ready','unproven');"
            )
            with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as sealed:
                sealed.stdin.write('begin;\n' + reserve + '\n')
                sealed.stdin.flush()
                assert sealed.stdout.readline().strip() == 'reserved'
                with ThreadPoolExecutor(1) as pool:
                    pending = pool.submit(sql, competing_ready)
                    try:
                        deadline = monotonic() + 8
                        while sql("""select exists(select from pg_stat_activity
                          where application_name='regional-reply-contender' and wait_event_type='Lock')""") != 't':
                            assert monotonic() < deadline and not pending.done(), 'Expected contested inbox row'
                            sleep(.03)
                    finally:
                        _, stderr = sealed.communicate('commit;\n', timeout=5)
                        assert sealed.returncode == 0, stderr
                    assert pending.result(timeout=8) == 'f'
            assert sql("select status from public.channel_message_inbox where id=2 and reply is null") == 'processing'
            print('PASS regional Meta reply proof, delivery revocation, concurrent legacy fence, one-shot claim and erasure')
            raise SystemExit(0)

        if args.paid_included:
            sql((ROOT / 'scripts' / 'test-regional-meta-paid-included-admission.sql').read_text())
        mode = 'paid_included' if args.paid_included else 'prepaid_grace'
        attempt = f"select teviq_billing_private.admit_regional_meta_{mode}"
        first = (attempt + "('beef0000-0000-4000-8000-000000000001','regional-admission-native','USD','whatsapp',"
                 "'fixture',7000,20000,1,'beef0000-0000-4000-8000-000000000011','beef0000-0000-4000-8000-000000000021');")
        second = (attempt + "('beef0000-0000-4000-8000-000000000002','regional-admission-native','USD','instagram',"
                  "'fixture',7000,20000,2,'beef0000-0000-4000-8000-000000000012','beef0000-0000-4000-8000-000000000022');")
        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as winner:
            winner.stdin.write('begin;\n' + first + '\n')
            winner.stdin.flush()
            try:
                assert winner.stdout.readline().strip() == 'reserved'
                with ThreadPoolExecutor(1) as pool:
                    pending = pool.submit(sql, "set application_name='regional-admission-contender';\n" + second)
                    try:
                        deadline = monotonic() + 8
                        while sql("""select exists(select from pg_stat_activity
                          where application_name='regional-admission-contender'
                            and wait_event_type='Lock' and wait_event='advisory')""") != 't':
                            assert monotonic() < deadline and not pending.done(), 'Expected contention on the shared token lock'
                            sleep(.03)
                    finally:
                        _, stderr = winner.communicate('commit;\n', timeout=5)
                        assert winner.returncode == 0, stderr
                    expected = 'insufficient_included_tokens' if args.paid_included else 'daily_spending_cap'
                    assert pending.result(timeout=8) == expected
            finally:
                if winner.poll() is None:
                    winner.terminate()
                    winner.communicate(timeout=5)

        assert sql(first) == 'recover_only'
        if args.paid_included:
            assert sql("""select jsonb_build_array(
              (select count(*) from public.ai_usage_events where id::text like 'beef0000%'),
              (select count(*) from teviq_billing_private.regional_prepaid_allocations),
              (select count(*) from teviq_billing_private.regional_groq_dispatches),
              teviq_billing_private.sum_regional_paid_included_commitments('pay_AdmissionNative'),
              (select count(*) from public.ai_wallet_reservations)
            )""") == '[1, 0, 0, 997000, 0]'
            print('PASS one concurrent paid included admission won; the loser created no usage event or hold')
            raise SystemExit(0)
        assert sql("""select jsonb_build_array(
          (select count(*) from public.ai_usage_events),
          (select count(*) from teviq_billing_private.regional_prepaid_allocations),
          (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations),
          (select count(*) from teviq_billing_private.regional_funded_admissions),
          (select count(*) from public.ai_wallet_reservations)
        )""") == '[1, 1, 7000, 1, 0]'
        print('PASS one concurrent regional Meta grace admission won; no loser usage, allocation or parent committed')
    finally:
        command('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
