"""Run two real regional admissions against one shared original-currency cap."""

from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
import json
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
modes.add_argument('--runtime-scope', action='store_true', help='run only the native regional routing fence fixture')
modes.add_argument('--runtime-wrapper', action='store_true', help='run both runtime rails from enrollment to final send')
modes.add_argument('--mixed-admission', action='store_true', help='run atomic mixed active paid holds in INR and USD')
modes.add_argument('--paid-split-settlement', action='store_true', help='run native split settlement order fixtures')
modes.add_argument('--mixed-runtime', action='store_true', help='run signed three-rail settlement and Meta delivery')
modes.add_argument('--funded-usage-review', choices=('INR','USD'), help='run private funded usage review in the exact original currency')
modes.add_argument('--postpaid-consent', action='store_true', help='run reviewed regional consent for INR and USD')
modes.add_argument('--subscription-settlement-advisory', choices=('INR','USD'),
                   help='run the scoped recurring charge settlement advisory in the exact currency')
modes.add_argument('--website-reply', action='store_true', help='run native receipt, delivery and cache checks for Website')
args = parser.parse_args()


def assert_waiting(query, active, message):
    deadline = monotonic() + 5
    while query() != 't':
        assert monotonic() < deadline and not active.done(), message
        sleep(.03)


def check_mixed_admission_contention(sql, psql):
    sql("""
      update teviq_billing_private.regional_paid_cycles
        set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';
      with history as (
        insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
        values(gen_random_uuid(),'regional-admission-native',(clock_timestamp() at time zone 'Asia/Kolkata')::date-1,
          'whatsapp','fixture',999500,clock_timestamp()-interval '1 day')
        returning id,created_at
      )
      insert into teviq_billing_private.regional_funded_admissions(reservation_id,brand_id,currency,channel,
        contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,usage_price_version,
        rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,funding_mode)
      select id,'regional-admission-native','USD','whatsapp','beef0000-0000-4000-8000-000000000031',
        'pay_AdmissionNative',99888,gen_random_uuid(),'credit-recharge-usd-v1',399,999500,
        created_at,created_at+interval '1 minute','paid_included' from history;
      select teviq_billing_private.record_regional_paid_usage_cap_policy(
        'regional-admission-native','user_RegionalAdmissionNative',gen_random_uuid(),
        'beef0000-0000-4000-8000-000000000031','USD','credit-recharge-usd-v1',500*399,500*399,'Asia/Kolkata');
    """)
    admit = "select teviq_billing_private.admit_regional_meta_paid_included_and_prepaid"
    first = admit + """('beef0000-0000-4000-8000-000000000091','regional-admission-native','USD','whatsapp',
      'fixture',1000,20000,(select id from public.channel_message_inbox
        where reply_operation_id='beef0000-0000-4000-8000-000000000021'),'beef0000-0000-4000-8000-000000000011','beef0000-0000-4000-8000-000000000021');"""
    second = admit + """('beef0000-0000-4000-8000-000000000092','regional-admission-native','USD','instagram',
      'fixture',1000,20000,(select id from public.channel_message_inbox
        where reply_operation_id='beef0000-0000-4000-8000-000000000022'),'beef0000-0000-4000-8000-000000000012','beef0000-0000-4000-8000-000000000022');"""
    with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as winner:
        winner.stdin.write('begin;\n' + first + '\n')
        winner.stdin.flush()
        outcome = winner.stdout.readline().strip()
        assert outcome == 'reserved', outcome
        with ThreadPoolExecutor(1) as pool:
            pending = pool.submit(sql, "set application_name='regional-mixed-admission-contender';\n" + second)
            try:
                assert_waiting(lambda: sql("""select exists(select from pg_stat_activity
                  where application_name='regional-mixed-admission-contender' and wait_event='advisory')"""), pending,
                  'Mixed contender did not wait for the included and prepaid budget decision')
            finally:
                _, stderr = winner.communicate('commit;\n', timeout=5)
                assert winner.returncode == 0, stderr
            assert pending.result(timeout=8) == 'daily_spending_cap'
    assert sql("""select jsonb_build_array(
      (select count(*) from public.ai_usage_events where id='beef0000-0000-4000-8000-000000000092'),
      (select count(*) from teviq_billing_private.regional_funded_admissions
        where reservation_id='beef0000-0000-4000-8000-000000000091' and included_hold_tokens=500),
      (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations),
      teviq_billing_private.sum_regional_paid_included_commitments('pay_AdmissionNative')
    )""") == '[0, 1, 500, 1000000]'
    print('PASS one mixed concurrent admission owns the exact included and prepaid cap; the loser has no rows')


def check_runtime_scope(sql, psql):
    brand = 'regional-admission-native'
    contract = 'beef0000-0000-4000-8000-000000000031'
    other = 'legacy-admission-native'
    legacy_id = 'beef0000-0000-4000-8000-000000000041'
    new_id = 'beef0000-0000-4000-8000-000000000042'
    settled_id = 'beef0000-0000-4000-8000-000000000043'
    operation = 'beef0000-0000-4000-8000-000000000044'
    cycle = 'beef0000-0000-4000-8000-000000000045'
    reader = 'teviq_billing_private.read_regional_meta_runtime_scope'
    setter = 'teviq_billing_private.set_regional_meta_runtime_scope'
    read_scope = f"select {reader}('{brand}')"
    assign = f"select {setter}('{brand}','{contract}','enabled','fixture-scope-review')"
    legacy = f"select public.reserve_ai_usage('{legacy_id}','{brand}','widget','fixture',20,10000)"
    attempt = f"select public.reserve_ai_usage('{new_id}','{brand}','widget','fixture',20,10000)"

    sql(f"""
      insert into public.brands(id,brand_name,brand_category,support_language)
        values('{other}','Legacy routing QA','Software','English');
      insert into public.ai_trial_limits(brand_id,enabled,starts_at,ends_at,access_mode) values
        ('{brand}',true,now()-interval '1 day',now()+interval '1 day','paid'),
        ('{other}',true,now()-interval '1 day',now()+interval '1 day','paid');
    """)
    assert sql(read_scope) == ''
    assert sql(f"select {reader}('{other}')") == ''
    assert sql(f"select {setter}('{brand}','{new_id}','enabled','fixture-scope-review')") == 'scope_unavailable'

    def race(first, first_outcome, second, second_outcome):
        with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as winner:
            winner.stdin.write('begin; ' + first + ';\n')
            winner.stdin.flush()
            assert winner.stdout.readline().strip() == first_outcome
            with ThreadPoolExecutor(1) as pool:
                loser = pool.submit(sql, "set application_name='regional-scope-waiter'; " + second + ';')
                try:
                    assert_waiting(lambda: sql("""select exists(select from pg_stat_activity
                      where application_name='regional-scope-waiter' and wait_event='advisory')"""), loser,
                      'Legacy and regional rail decisions did not share the advisory lock')
                finally:
                    _, stderr = winner.communicate('commit;\n', timeout=5)
                    assert winner.returncode == 0, stderr
                assert loser.result(timeout=5) == second_outcome

    race(legacy, 'allowed', assign, 'legacy_usage_unresolved')
    assert sql(read_scope) == ''
    sql(f"select public.finish_ai_usage('{legacy_id}',4,5,9)")
    assert sql(f"select status, total_tokens from public.ai_usage_events where id='{legacy_id}'") == 'completed|9'
    sql(f"""
      insert into public.ai_usage_cycles
        (id,brand_id,period_start,period_end,included_allowance,cycle_kind)
      values('{cycle}','{brand}',now()-interval '60 days',now()-interval '30 days',10000,'paid');
      insert into public.ai_wallet_reservations
        (id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,credit_reserved_subpaise,
          rate_subpaise_per_million,status,purchased_units_reserved,chat_operation_id,chat_origin,chat_attempt)
      values('{settled_id}','{brand}','{cycle}','widget','fixture',20,20,0,100,'settled',0,'{operation}','customer',1);
    """)
    with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True) as stale:
        stale.stdin.write("begin isolation level repeatable read; select 'snapshot';\n")
        stale.stdin.flush()
        assert stale.stdout.readline().strip() == 'snapshot'
        race(assign, 'assigned', attempt, 'regional_funding_required')
        _, stderr = stale.communicate(attempt + ';\n', timeout=5)
        assert stale.returncode and 'could not serialize access due to concurrent update' in stderr

    assert json.loads(sql(read_scope)) == {
        'brandId': brand, 'contractRequestId': contract, 'currency': 'USD', 'state': 'enabled'
    }
    assert sql(f"select {reader}('{other}')") == ''
    assert sql(assign) == 'already_assigned'
    assert sql(f"select {setter}('{other}','{contract}','enabled','fixture-scope-review')") == 'scope_conflict'
    assert sql(f"select public.reserve_ai_usage_for_grace('{new_id}','{brand}','whatsapp','fixture',20,10000)") == 'regional_funding_required'
    wallet = f"select public.reserve_wallet_usage('{new_id}','{brand}','widget','fixture',20,100)"
    assert sql('set role service_role; ' + wallet) == 'regional_funding_required'
    assert sql(wallet.replace(new_id, settled_id)) == 'duplicate'
    assert sql(wallet.replace(new_id, settled_id).replace(',20,100)', ',21,100)')) == 'regional_funding_required'
    chat = f"select public.reserve_funded_chat_usage('{new_id}','{brand}','widget','fixture',20,10000,100,'{operation}','customer',1)"
    assert sql(chat) == 'duplicate'
    assert sql(chat.replace(operation, new_id)) == 'regional_funding_required'
    assert sql(attempt.replace(brand, other)) == 'allowed'
    other_wallet = wallet.replace(brand, other)
    assert sql(other_wallet) == sql(other_wallet.replace(
        'select public.reserve_wallet_usage(', 'select outcome from public.reserve_wallet_usage_with_context('))
    assert sql(f"select count(*) from public.ai_usage_events where id='{new_id}' and brand_id='{brand}'") == '0'

    assert sql(assign.replace('enabled', 'paused')) == 'state_changed'
    assert json.loads(sql(read_scope))['state'] == 'paused'
    assert sql(attempt) == 'regional_funding_required'
    assert sql(assign) == 'state_changed'
    sql("""update teviq_billing_private.regional_credit_test_plan_attestations set withdrawn_at=clock_timestamp()
      where provider_plan_id='plan_AdmissionNative'""")
    assert json.loads(sql(read_scope))['state'] == 'paused'
    assert sql(attempt) == 'regional_funding_required'
    assert sql(assign) == 'scope_unavailable'
    assert sql(assign.replace('enabled', 'paused')) == 'state_changed'
    assert sql(attempt) == 'regional_funding_required'

    assert sql(f"""
      select bool_and(not has_function_privilege(role_name, function_name, 'EXECUTE')) from
        unnest(array['anon','authenticated','service_role']) role_name cross join
        unnest(array['{reader}(text)','{setter}(text,uuid,text,text)',
          'teviq_billing_private.legacy_ai_new_usage_is_fenced(text)']) function_name
    """) == 't'
    assert sql("""select bool_and(not has_table_privilege(role_name, 'teviq_billing_private.regional_meta_runtime_scope',
      'SELECT,INSERT,UPDATE,DELETE')) from unnest(array['anon','authenticated','service_role']) role_name""") == 't'
    assert sql("""select has_function_privilege('service_role','public.reserve_ai_usage(uuid,text,text,text,integer,integer)','EXECUTE')
      and not has_function_privilege('authenticated','public.reserve_ai_usage(uuid,text,text,text,integer,integer)','EXECUTE')""") == 't'
    print('PASS regional routing scope: exact current review, both race orders, fixed snapshots, legacy replay and ACLs')



def check_runtime_delivery(sql, psql):
    worker = 'beef0000-0000-4000-8000-000000000011'
    inbox = sql(f"select id from public.channel_message_inbox where worker_id='{worker}'")
    retry_inbox = sql(f"""
      insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,
        message,event_at,status,worker_id,lease_until)
      select channel,account_id,'legacy-stale-retry',brand_id,customer_id,message,event_at,'ready',worker_id,lease_until
      from public.channel_message_inbox where id={inbox} returning id;
    """)
    attempts = [
        f"select public.transition_channel_message({inbox},'{worker}','ready','stale reply')",
        f"select public.authorize_platform_retry_send({retry_inbox},'{worker}',false,true)"
    ]
    with ExitStack() as stack:
        snapshots = [stack.enter_context(subprocess.Popen(
            [str(BIN / 'psql'), *psql], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True)) for _ in attempts]
        for stale in snapshots:
            stale.stdin.write("begin isolation level repeatable read; select 'snapshot';\n")
            stale.stdin.flush()
            assert stale.stdout.readline().strip() == 'snapshot'

        sql((ROOT / 'scripts' / 'test-regional-meta-runtime-wrapper.sql').read_text())
        for stale, attempt in zip(snapshots, attempts):
            _, stderr = stale.communicate(attempt + ';\n', timeout=5)
            assert stale.returncode and 'could not serialize access due to concurrent update' in stderr, stderr

    print('PASS enrolled regional runtime: both rails, pause/recovery, one-shot send, and legacy delivery fence')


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
            migration('0072') if args.runtime_scope else migration('0072').split('-- Preserve the temporary daily cap', 1)[0],
            migration('20261220175000').split('alter table public.ai_usage_funding_corrections')[0],
            migration('20261220200000').split('-- Older queued messages')[0]
        ]
        setup += [migration(version) for version in (
            '20261217184200','20261221170220','20261221170905','20261221171832',
            '20261221172125','20261221172356','20261221172914'
        )]
        if args.settlement or args.paid_included_settlement or args.paid_split_settlement or args.reply_delivery or args.runtime_wrapper or args.mixed_runtime or args.website_reply:
            setup.append(migration('20261221173002'))
        if args.reply_delivery or args.runtime_wrapper or args.mixed_runtime or args.postpaid_consent or args.website_reply:
            platform = team[team.index('create table public.platform_team_members'):].split(
                'create function public.list_platform_team_workspace_scopes', 1)[0]
            setup.append(platform)
            if not args.postpaid_consent:
                setup += [f'create table public.{table}(brand_id text,customer_id text);'
                          for table in ('chat_logs','conversation_states','leads','return_requests')]
                setup += [migration(version) for version in (
                    '0029','0032','20261218194000','20261218195000','20261219231300','20261219232200',
                    '20261220020135','20261220203000','20261221174004','20261221180640'
                )]
        sql('\n'.join(setup))
        if args.subscription_settlement_advisory:
            # Install the saved report store and its existing legacy ledger view.
            # Unrelated mutation RPCs are outside this read-only native fixture.
            for version, end in (
                ('20261208011317','create function public.record_verified_subscription_refund'),
                ('20261208013724','create function public.record_verified_wallet_refund'),
                ('20261216162647','create index billing_paid_upgrade_quotes_subscription_idx'),
                ('20261216192236','create unique index billing_one_open_paid_upgrade_per_subscription'),
                ('20261217073300','create unique index'),
                ('20261217073845','create unique index ai_wallet_auto_topup_one_pending_reservation'),
                ('20261217074359','-- The service must have fetched this order'),
                ('20261217080443','create index auto_topup_adjustments_reservation'),
                ('20261220125647','-- Exact linked provider IDs'),
                ('20261220131437','create index razorpay_test_settled_entry_identity_idx'),
                ('20261221153437','-- Lock current Platform Owner authority')
            ):
                if version == '20261217080443':
                    sql("alter table public.billing_paid_upgrade_intents add column proration_outcome text, "
                        "add column proration_payment_id text, add column proration_order_id text;")
                    refund_table = migration('20261216203439').split('create table public.billing_paid_upgrade_refunds', 1)[1]
                    sql('create table public.billing_paid_upgrade_refunds' + refund_table.split('create index', 1)[0])
                sql(migration(version).split(end, 1)[0])
            sql(migration('20261221182121'))
            for fixture in ('test-regional-meta-admission-contention.sql','test-regional-subscription-settlement-advisory.sql'):
                source = (ROOT / 'scripts' / fixture).read_text()
                sql(f"set teviq.fixture_admission_currency='{args.subscription_settlement_advisory}'; " + source)
            print(f'PASS signed {args.subscription_settlement_advisory} charge basis, exact scope and unallocated saved reports')
            raise SystemExit(0)
        if args.funded_usage_review:
            platform = team[team.index('create table public.platform_team_members'):].split(
                'create function public.list_platform_team_workspace_scopes', 1)[0]
            sql(platform)
            sql('alter table public.platform_team_workspace_access_audit add column permission text;')
            sql(migration('20261219214309').split('create function public.read_platform_funded_usage_review', 1)[0])
            owner_lock = migration('20261220022302').split('create function public.record_verified_wallet_refund_as_platform_owner', 1)[0]
            sql(owner_lock)
            for version in ('20261221173002','20261221172956','20261221175517','20261221175610','20261221180602','20261221181134'):
                sql(migration(version))
            source = (ROOT / 'scripts' / 'test-regional-meta-admission-contention.sql').read_text()
            sql(f"set teviq.fixture_admission_currency='{args.funded_usage_review}'; " + source)
            source = (ROOT / 'scripts' / 'test-regional-funded-usage-review.sql').read_text()
            sql(f"set teviq.fixture_admission_currency='{args.funded_usage_review}'; " + source)
            sql((ROOT / 'scripts' / 'test-regional-funded-usage-review-rpc.sql').read_text())
            print(f'PASS regional funded review scope, exact {args.funded_usage_review} totals, cursor, redaction and read-only guarantees')
            raise SystemExit(0)
        if args.postpaid_consent:
            sql(migration('20261221180859'))
            native = (ROOT / 'scripts' / 'test-regional-meta-admission-contention.sql').read_text()
            fixture = (ROOT / 'scripts' / 'test-regional-postpaid-consent.sql').read_text()
            for currency in ('INR', 'USD'):
                sql(f"begin; set local teviq.fixture_admission_currency='{currency}';\n" + native + fixture + '\nrollback;')
            print('PASS exact reviewed regional postpaid consent in INR and USD, current owner, signed cycle, supersession and revocation')
            raise SystemExit(0)
        if args.mixed_admission:
            sql(migration('20261221173002'))
            sql(migration('20261221175517'))
            native = (ROOT / 'scripts' / 'test-regional-meta-admission-contention.sql').read_text()
            fixture = (ROOT / 'scripts' / 'test-regional-mixed-paid-admission.sql').read_text()
            for currency in ('INR', 'USD'):
                sql(f"begin; set local teviq.fixture_admission_currency='{currency}';\n" + native + fixture + '\nrollback;')
            print('PASS exact INR and USD included-first holds, prepaid caps, short funding rollback and replay')
            sql(native)
            check_mixed_admission_contention(sql, psql)
            raise SystemExit(0)
        native = (ROOT / 'scripts' / 'test-regional-meta-admission-contention.sql').read_text()
        if not args.mixed_runtime:
            sql(native)
        if args.website_reply:
            purchased = migration('20261220175000').split('create table public.ai_purchased_credit_lots', 1)[1]
            sql('create table public.ai_purchased_credit_lots' + purchased.split('create index', 1)[0])
            for version in (
                '20261221174157','20261221174526','20261221175407','20261221172956','20261221175517',
                '20261221175610','20261221180022','20261221175333','20261221180641','20261221182017',
                '20261221182318','20261221182418'
            ):
                sql(migration(version))
            sql((ROOT / 'scripts' / 'test-regional-website-verified-reply.sql').read_text())
            print('PASS exact Website receipt, grace and active paid split settlement, cached replay, revocation and late erasure')
            raise SystemExit(0)
        if args.runtime_scope or args.runtime_wrapper or args.mixed_runtime:
            purchased = migration('20261220175000').split('create table public.ai_purchased_credit_lots', 1)[1]
            sql('create table public.ai_purchased_credit_lots' + purchased.split('create index', 1)[0])
            wallet = migration('20261208062751')
            current_wallet = purchased.split('create or replace function public.reserve_wallet_usage_with_context', 1)[1]
            sql('create or replace function public.reserve_wallet_usage_with_context' +
                current_wallet.split('create or replace function public.settle_wallet_usage', 1)[0])
            sql(wallet[wallet.index('revoke all on function public.reserve_wallet_usage_with_context'):
                       wallet.index('create or replace function public.reserve_wallet_usage(')])
            sql(wallet[wallet.index('create or replace function public.reserve_funded_ai_usage'):])
            sql(migration('20261221030748'))
            sql(migration('20261221174157'))
            if args.runtime_scope:
                check_runtime_scope(sql, psql)
            else:
                sql(migration('20261221174526'))
                sql(migration('20261221175407'))
                if args.mixed_runtime:
                    for version in ('20261221172956','20261221175517','20261221175610','20261221180022'):
                        sql(migration(version))
                    prior = (ROOT / 'scripts' / 'test-regional-meta-runtime-wrapper.sql').read_text()
                    sql('begin;\n' + native + prior + '\nrollback;')
                    mixed = (ROOT / 'scripts' / 'test-regional-mixed-meta-runtime.sql').read_text()
                    for currency in ('INR','USD'):
                        sql(f"begin; set local teviq.fixture_admission_currency='{currency}';\n" + native + mixed + '\nrollback;')
                    print('PASS mixed regional runtime in INR and USD and existing paid-only and prepaid grace delivery')
                else:
                    check_runtime_delivery(sql, psql)
            raise SystemExit(0)
        if args.settlement:
            sql((ROOT / 'scripts' / 'test-regional-sealed-groq-settlement.sql').read_text())
            print('PASS regional Groq receipt settlement: exact split, verified zero, unknown and adjustment holds, replay')
            raise SystemExit(0)

        if args.paid_split_settlement:
            for version in ('20261221172956','20261221175517','20261221175610'):
                sql(migration(version))
            for regression in ('test-regional-sealed-groq-settlement.sql', 'test-regional-paid-included-settlement.sql'):
                sql('begin;\n' + (ROOT / 'scripts' / regression).read_text() + '\nrollback;')
            sql((ROOT / 'scripts' / 'test-regional-paid-split-settlement.sql').read_text())
            print('PASS paid split settlement orders, unknown and adjustment holds, exact caps and owner balance, replay')
            raise SystemExit(0)

        if args.paid_included_settlement:
            sql((ROOT / 'scripts' / 'test-regional-paid-included-settlement.sql').read_text())
            print('PASS included settlement: exact actual usage, verified zero, late evidence and preserved unknown holds')
            raise SystemExit(0)

        if args.reply_delivery:
            erasure = (ROOT / 'scripts' / 'test-regional-meta-reply-erasure.sql').read_text()
            sql('begin;\n' + erasure + '\nrollback;')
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
            reservation = "'beef0000-0000-4000-8000-000000000002'"
            worker = "'beef0000-0000-4000-8000-000000000012'"
            arguments = f"'regional-admission-native',{reservation},{worker}"
            dispatch = sql(f"select teviq_billing_private.claim_regional_groq_dispatch({arguments})->>'dispatchId'")
            record = (
                f"select teviq_billing_private.record_regional_groq_meta_reply_receipt({arguments},'{dispatch}',"
                "'req_eraseMeta','chatcmpl-eraseMeta',200,3,2,5,'fixture',0,'Verified reply');"
            )
            assert sql(record) == 'recorded'
            assert sql(f"select teviq_billing_private.settle_regional_groq_usage("
                       f"'regional-admission-native',{reservation},'{dispatch}')") == 'settled'
            publish = f"select teviq_billing_private.publish_regional_meta_reply({arguments},'{dispatch}','Verified reply');"
            erase = (
                "set application_name='regional-erasure-contender';"
                "select public.erase_customer_support_records('regional-admission-native','NativeAdmissionCustomer',true);"
            )
            with subprocess.Popen([str(BIN / 'psql'), *psql], stdin=subprocess.PIPE,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as published:
                published.stdin.write('begin;\n' + publish + '\n')
                published.stdin.flush()
                assert published.stdout.readline().strip() == 'published'
                with ThreadPoolExecutor(1) as pool:
                    pending_erasure = pool.submit(sql, erase)
                    try:
                        deadline = monotonic() + 8
                        while sql("""select exists(select from pg_stat_activity
                          where application_name='regional-erasure-contender' and wait_event_type='Lock')""") != 't':
                            assert monotonic() < deadline and not pending_erasure.done(), 'Expected publication and erasure serialization'
                            sleep(.03)
                    finally:
                        _, stderr = published.communicate('commit;\n', timeout=5)
                        assert published.returncode == 0, stderr
                    assert pending_erasure.result(timeout=8)
            assert sql(f"select exists (select from public.channel_message_inbox where id=2 and status='resolved'"
                       f" and customer_id='erased:2' and regional_reservation_id={reservation} and reply is null)"
                       f" and not exists (select from teviq_billing_private.regional_meta_reply_proofs where inbox_id=2)"
                       f" and exists (select from teviq_billing_private.regional_groq_receipts where reservation_id={reservation});") == 't'
            assert sql(publish) == 'publication_unavailable'
            assert sql(record) == 'reply_proof_unavailable'
            print('PASS regional Meta reply proof, delivery revocation, legacy contention, and in-place erasure after concurrent publication')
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
