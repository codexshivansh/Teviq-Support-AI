"""Exercise funded wallet reservations on disposable, real PostgreSQL connections."""
import concurrent.futures
import json
import statistics
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BIN = Path('/opt/homebrew/opt/postgresql@17/bin')

with tempfile.TemporaryDirectory(prefix='teviq-test-wallet-', dir='/tmp') as directory:
    data = Path(directory) / 'data'
    socket = Path(directory) / 'socket'
    socket.mkdir()

    def command(*args, input_text=None):
        return subprocess.run(args, input=input_text, text=True, capture_output=True,
                              check=True).stdout.strip()

    command(str(BIN / 'initdb'), '-D', str(data), '-A', 'trust', '--no-instructions')
    subprocess.run([str(BIN / 'pg_ctl'), '-D', str(data), '-l',
                    str(Path(directory) / 'postgres.log'), '-o',
                    f"-k {socket} -p 55439 -F -c listen_addresses=''", '-w', 'start'],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    try:
        def sql(query):
            return command(str(BIN / 'psql'), '-h', str(socket), '-p', '55439',
                           '-d', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-At',
                           '-c', query)

        def migration(name):
            command(str(BIN / 'psql'), '-h', str(socket), '-p', '55439',
                    '-d', 'postgres', '-X', '-v', 'ON_ERROR_STOP=1', '-f',
                    str(ROOT / 'supabase' / 'migrations' / name))

        sql("""create role anon; create role authenticated; create role service_role;
          create table brands(id text primary key); insert into brands values('a'),('b'),('c');
          create table billing_subscriptions(id uuid primary key,brand_id text,plan_version text,owner_user_id text,
            access_started_at timestamptz,trial_ends_at timestamptz,paid_until timestamptz,
            cancel_requested_at timestamptz,cancelled_at timestamptz,
            review_required boolean default false,provider_status text,
            last_checked_at timestamptz,features jsonb);
          create table billing_subscription_payments(subscription_id uuid,payment_id text primary key,
            period_start timestamptz,period_end timestamptz);
          create function billing_channel_allowed(text,text) returns boolean language sql as
            $$select true$$;""")
        for name in ('0027_add_ai_trial_usage.sql', '0031_add_ai_access_modes.sql',
                     '0037_add_internal_ai_access.sql', '0064_wallet_usage_foundation.sql',
                     '0065_subscription_usage_cycles.sql', '0066_atomic_funded_ai_usage.sql',
                     '0067_prevent_trial_wallet_spend.sql',
                     '0068_reconcile_unknown_funded_usage.sql',
                     '0069_prioritize_released_included_tokens.sql',
                     '0070_prevent_overlapping_usage_cycles.sql',
                     '0072_verified_renewal_grace.sql',
                     '0074_atomic_additional_usage_caps.sql',
                     '0076_verified_wallet_recharges.sql',
                     '0077_wallet_recharge_review.sql',
                     '0078_freeze_disputed_prepaid_spend.sql',
                     '20261208013011_guard_wallet_posting_during_review.sql',
                     '20261208015307_share_wallet_spending_capacity.sql',
                     '20261208062215_record_wallet_usage_alerts.sql',
                     '20261208062751_record_wallet_funding_blocks.sql',
                     '20261208063257_wallet_alert_email_outbox.sql'):
            migration(name)
        sql("""insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,
          ends_at,max_calls_per_day,max_tokens_per_day)
          values('a',true,'paid',now()-interval '1 hour',now()+interval '3 days',100,10000),
          ('b',true,'paid',now()-interval '1 hour',now()+interval '3 days',100,10000),
          ('c',true,'paid',now()-interval '1 hour',now()+interval '3 days',100,10000);
          insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
          values(gen_random_uuid(),'a',now()-interval '1 hour',now()+interval '3 days',100),
          (gen_random_uuid(),'b',now()-interval '1 hour',now()+interval '3 days',100),
          (gen_random_uuid(),'c',now()-interval '1 hour',now()+interval '3 days',0);
          select post_wallet_credit(gen_random_uuid(),'a','contention-funding',100);
          select post_wallet_credit(gen_random_uuid(),'c','cap-funding',100);
          select set_ai_spending_caps('c',40,40,'Asia/Kolkata');""")
        try:
            sql("""insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
              values(gen_random_uuid(),'a',now(),now()+interval '1 day',100)""")
            raise AssertionError('Overlapping cycle was accepted')
        except subprocess.CalledProcessError as error:
            assert 'ai_usage_cycles_no_overlap' in error.stderr

        def reserve(index):
            identity = uuid.uuid4()
            channel = ('widget', 'whatsapp', 'instagram')[index % 3]
            state = sql(f"select reserve_funded_ai_usage('{identity}','a',"
                        f"'{channel}','model',60,100000,1000000)")
            return (identity, state)

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            results = list(pool.map(reserve, range(20)))
        allowed = [identity for identity, state in results if state == 'allowed']
        assert len(allowed) == 3, results  # 100 included + 100 prepaid, each 60 max.
        assert all(state in ('allowed', 'insufficient_credit') for _, state in results)
        assert sql("select available_subpaise||':'||reserved_subpaise from ai_credit_accounts where brand_id='a'") == '20:80'
        assert sql("select included_reserved from ai_usage_cycles where brand_id='a'") == '100'
        assert sql("select count(*) from ai_usage_events where brand_id='a'") == '3'
        assert sql("select count(*) from ai_wallet_reservations where brand_id='b'") == '0'
        assert sql("select count(*) from ai_credit_accounts where brand_id='b'") == '0'
        other_id = uuid.uuid4()
        assert sql(f"select reserve_funded_ai_usage('{other_id}','b','instagram',"
                   "'model',60,100000,1000000)") == 'allowed'
        assert sql("select included_reserved from ai_usage_cycles where brand_id='b'") == '60'

        # Settle the reservations holding included tokens first, then the
        # prepaid reservation can absorb their released included capacity.
        allowed.sort(key=lambda identity: int(sql(
            f"select included_reserved from ai_wallet_reservations where id='{identity}'")),
            reverse=True)
        for identity in allowed:
            assert sql(f"select settle_funded_ai_usage('{identity}',0,10,10)") == 'settled'
        assert sql("select available_subpaise||':'||reserved_subpaise from ai_credit_accounts where brand_id='a'") == '100:0'
        assert sql("select included_used||':'||included_reserved from ai_usage_cycles where brand_id='a'") == '30:0'
        assert sql("select count(*) from ai_credit_ledger where brand_id='a' and entry_type='usage'") == '0'
        assert sql("select included_reserved from ai_usage_cycles where brand_id='b'") == '60'
        def capped_reserve(index):
            identity = uuid.uuid4()
            channel = ('widget', 'whatsapp', 'instagram')[index % 3]
            return sql(f"select reserve_funded_ai_usage('{identity}','c',"
                       f"'{channel}','model',10,100000,1000000)")

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            capped_results = list(pool.map(capped_reserve, range(20)))
        assert capped_results.count('allowed') == 4, capped_results
        assert capped_results.count('daily_spending_cap') == 16, capped_results
        assert sql("select reserved_subpaise from ai_credit_accounts where brand_id='c'") == '40'
        assert sql("select count(*) from ai_wallet_reservations where brand_id='c'") == '4'
        assert sql("select capacity.daily_remaining||':'||capacity.cycle_remaining from ai_usage_cycles cycle "
                   "cross join lateral wallet_spending_capacity('c',cycle.id) capacity where cycle.brand_id='c'") == '0:0'
        assert sql("select count(*) from ai_usage_events where brand_id='c'") == '4'
        assert sql("select count(*) from ai_wallet_usage_alerts where brand_id='c' "
                   "and kind='daily_spending_cap' and window_ends_at > now()") == '1'
        assert sql("select set_ai_spending_caps('c',null,40,'Asia/Kolkata')") == ''
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            assert list(pool.map(capped_reserve, range(4))) == ['cycle_spending_cap'] * 4
        assert sql("select count(*) from ai_wallet_usage_alerts where brand_id='c' "
                   "and kind='cycle_spending_cap' and window_ends_at is null") == '1'
        assert sql("select count(*) from ai_usage_events where brand_id='c'") == '4'
        recharge = uuid.uuid4()
        sql(f"""insert into ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,
          total_paise,provider_order_id,status) values('{recharge}','b','owner-b',
          10000,0,10000,'order_review','order_created')""")
        with subprocess.Popen([str(BIN / 'psql'), '-h', str(socket), '-p', '55439',
                               '-d', 'postgres', '-XqAt', '-v', 'ON_ERROR_STOP=1'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as reviewer:
            reviewer.stdin.write(f"begin; update ai_wallet_recharges set review_required=true where id='{recharge}';\n"
                                 "select 'review holds row lock';\n")
            reviewer.stdin.flush()
            assert reviewer.stdout.readline().strip() == 'review holds row lock'
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                posting = pool.submit(sql, "set lock_timeout='5s'; set application_name='wallet-contention-post'; "
                                      f"select post_verified_wallet_recharge('{recharge}','b','order_review',"
                                      "'pay_review',10000,'INR');")
                try:
                    deadline = time.monotonic() + 3
                    while time.monotonic() < deadline:
                        if sql("select count(*) from pg_stat_activity where application_name="
                               "'wallet-contention-post' and wait_event_type='Lock'") == '1':
                            break
                        time.sleep(0.03)
                    else:
                        raise AssertionError('Credit posting did not wait for the review lock')
                finally:
                    reviewer.stdin.write('commit;\n')
                    reviewer.stdin.flush()
                try:
                    posting.result()
                    raise AssertionError('Credit posted despite concurrent recharge review')
                except subprocess.CalledProcessError as error:
                    assert 'Recharge requires review' in error.stderr
            reviewer.stdin.close()
            assert reviewer.wait(timeout=5) == 0
        assert sql(f"select count(*) from ai_credit_ledger where brand_id='b' and reference='recharge:{recharge}'") == '0'
        sql("insert into billing_subscriptions(id,brand_id,owner_user_id) "
            "values(gen_random_uuid(),'a','owner-a'),(gen_random_uuid(),'b','owner-b')")

        usage_ids = [uuid.uuid4() for _ in range(7)]
        for index, identity in enumerate(usage_ids):
            channel = ('widget', 'whatsapp', 'instagram')[index % 3]
            assert sql(f"select reserve_funded_ai_usage('{identity}','a',"
                       f"'{channel}','model',10,100000,1000000)") == 'allowed'
        assert sql("select count(*) from ai_wallet_usage_alerts where brand_id='a'") == '0'
        with concurrent.futures.ThreadPoolExecutor(max_workers=7) as pool:
            assert list(pool.map(
                lambda identity: sql(f"select settle_funded_ai_usage('{identity}',0,10,10)"),
                usage_ids)) == ['settled'] * 7
        assert sql(f"select settle_funded_ai_usage('{usage_ids[0]}',0,10,10)") == 'already_settled'
        assert sql("select string_agg(threshold_percent::text,',' order by threshold_percent) "
                   "from ai_wallet_usage_alerts where brand_id='a'") == '50,80,90,95,100'
        assert sql("select count(*) from ai_wallet_usage_alerts where brand_id='b'") == '0'
        assert sql("set role service_role; select count(*) "
                   "from recent_wallet_usage_alerts('a','owner-a')").splitlines()[-1] == '5'
        assert sql("set role service_role; select count(*) "
                   "from recent_wallet_usage_alerts('a','owner-b')").splitlines()[-1] == '0'
        assert sql("select has_function_privilege('authenticated', "
                   "'recent_wallet_usage_alerts(text,text)','execute')") == 'f'
        assert sql("select has_table_privilege('service_role', "
                   "'ai_wallet_usage_alerts','insert')") == 'f'
        assert sql("select count(*) from ai_wallet_usage_alerts where kind='low_prepaid'") == '0'
        for _ in range(3):
            identity = uuid.uuid4()
            assert sql(f"select reserve_funded_ai_usage('{identity}','a',"
                       "'instagram','model',101,100000,1000000)") == 'insufficient_credit'
            assert sql(f"select count(*) from ai_usage_events where id='{identity}'") == '0'
        assert sql("select count(*) from ai_wallet_usage_alerts where brand_id='a' "
                   "and kind='insufficient_credit'") == '1'
        assert sql("select has_function_privilege('service_role', "
                   "'reserve_wallet_usage_with_context(uuid,text,text,text,integer,bigint)','execute')") == 'f'
        sql("select post_wallet_credit(gen_random_uuid(),'a','low-balance-fill',99999900)")
        for crossing in (1, 2):
            identity = uuid.uuid4()
            assert sql(f"select reserve_funded_ai_usage('{identity}','a',"
                       "'whatsapp','model',10,100000,1000000)") == 'allowed'
            assert sql("select count(*) from ai_wallet_usage_alerts "
                       "where kind='low_prepaid'") == str(crossing - 1)
            assert sql(f"select settle_funded_ai_usage('{identity}',0,1,1)") == 'settled'
            assert sql(f"select settle_funded_ai_usage('{identity}',0,1,1)") == 'already_settled'
            assert sql("select count(*) from ai_wallet_usage_alerts "
                       "where kind='low_prepaid'") == str(crossing)
            assert sql("select post_wallet_credit(gen_random_uuid(),'a',"
                       f"'low-balance-recovery-{crossing}',1)") == 'posted'
        assert sql("select count(*) from ai_wallet_alert_emails where brand_id='a'") == '8'

        def claim_email(_):
            lease_id = uuid.uuid4()
            alert_id = sql("select alert_id from claim_wallet_alert_email"
                           f"('a','{lease_id}')")
            return (alert_id, lease_id)

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            claims = [(alert_id, lease_id) for alert_id, lease_id in pool.map(claim_email, range(12)) if alert_id]
        assert len(claims) == len({alert_id for alert_id, _ in claims}) == 8
        message, lease = claims[0]
        fingerprint = 'a' * 64
        preparation = f"select prepare_wallet_alert_email('{message}','{lease}',"
        assert sql(preparation + f"'owner-b','{fingerprint}')") == 'f'
        assert sql(preparation + f"'owner-a','{fingerprint}')") == 't'
        assert sql(preparation + f"'owner-a','{'b' * 64}')") == 'f'
        sql(f"update ai_wallet_alert_emails set lease_until=now()-interval '1 second' where alert_id='{message}'")
        reclaimed, fresh_lease = claim_email(0)
        assert reclaimed == message and fresh_lease != lease
        assert sql(preparation + f"'owner-a','{fingerprint}')") == 'f'
        assert sql(f"select prepare_wallet_alert_email('{message}','{fresh_lease}','owner-a','{fingerprint}')") == 't'
        provider = uuid.uuid4()
        finish = f"select finish_wallet_alert_email('{message}',"
        assert sql(finish + f"'{lease}','accepted','{provider}',null)") == 'f'
        assert sql(finish + f"'{fresh_lease}','accepted','{provider}',null)") == 't'
        assert sql(finish + f"'{fresh_lease}','accepted','{provider}',null)") == 'f'
        expired, expired_lease = claims[1]
        assert sql(f"select prepare_wallet_alert_email('{expired}','{expired_lease}','owner-a','{fingerprint}')") == 't'
        untouched, _ = claims[2]
        sql(f"update ai_wallet_alert_emails set lease_until=now()-interval '1 second',"
            f"expires_at=now()-interval '1 minute' where alert_id in ('{expired}','{untouched}')")
        assert claim_email(0)[0] == ''
        assert sql(f"select status from ai_wallet_alert_emails where alert_id='{expired}'") == 'needs_review'
        assert sql(f"select status from ai_wallet_alert_emails where alert_id='{untouched}'") == 'expired'
        assert sql("select has_function_privilege('authenticated', "
                   "'claim_wallet_alert_email(text,uuid)','execute')") == 'f'
        assert sql("select has_table_privilege('service_role', 'ai_wallet_alert_emails','select')") == 'f'

        migration('0080_auditable_funded_usage_split.sql')
        migration('20261217184200_record_funded_groq_provider_receipts.sql')
        migration('20261217195247_reconcile_stale_funded_ai_usage.sql')
        for _ in range(4):
            identity = uuid.uuid4()
            assert sql(f"select reserve_funded_ai_usage('{identity}','a',"
                       "'whatsapp','model',10,100000,1000000)") == 'allowed'
            for table in ('ai_usage_events', 'ai_wallet_reservations'):
                sql(f"update {table} set created_at=now()-interval '6 minutes' where id='{identity}'")
            entrants = threading.Barrier(12)

            def settle_or_reconcile(index):
                provider = index % 2 == 0
                if provider:
                    action = f"settle_funded_groq_usage('{identity}',2,3,5,'req_{identity.hex}',null,200)"
                else:
                    action = f"reconcile_funded_ai_usage('{identity}','a',2,3,5,'groq-race-proof','test-operator')"
                entrants.wait(timeout=10)
                try:
                    result = sql(f"set lock_timeout='5s'; select {action}").splitlines()[-1]
                except subprocess.CalledProcessError as error:
                    if provider or 'Conflicting usage reconciliation' not in error.stderr:
                        raise
                    result = 'settled_by_provider'
                return provider, result

            with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                outcomes = list(pool.map(settle_or_reconcile, range(12)))
            winner, = [provider for provider, result in outcomes if result == 'settled']
            assert all(result in ('settled', 'already_settled') if provider else
                       result in ('settled', 'already_reconciled', 'settled_by_provider') for provider, result in outcomes)
            assert sql(f"select count(*)||':'||sum(amount_subpaise) from ai_credit_ledger "
                       f"where reservation_id='{identity}'") == '1:-5'
            assert sql(f"select count(*) from ai_usage_reconciliations where reservation_id='{identity}'") == str(int(not winner))
            assert sql(f"select e.status||':'||e.total_tokens||':'||r.actual_tokens "
                       f"from ai_usage_events e join ai_wallet_reservations r on r.id=e.id where e.id='{identity}'") == 'completed:5:5'
            assert sql(f"select count(*) from ai_groq_request_receipts where reservation_id='{identity}'") == '1'
        migration('20261217213507_reconcile_concurrent_included_usage.sql')

        def correction_fixture(brand):
            sql(f"""insert into brands(id) values('{brand}');
              insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,
                max_calls_per_day,max_tokens_per_day)
              values('{brand}',true,'paid',now()-interval '2 hours',now()+interval '1 day',100,10000);
              insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
              values(gen_random_uuid(),'{brand}',now()-interval '2 hours',now()+interval '1 day',100);
              select post_wallet_credit(gen_random_uuid(),'{brand}','test-funding',1000000);
              select set_ai_spending_caps('{brand}',20000,20000,'Asia/Kolkata');""")

        def hold(brand, channel, ceiling):
            request = uuid.uuid4()
            assert sql(f"select reserve_funded_ai_usage('{request}','{brand}',"
                       f"'{channel}','model',{ceiling},100000,199000000)") == 'allowed'
            return request

        def complete(request, actual):
            return sql(f"select settle_funded_ai_usage('{request}',{actual},0,{actual})")

        def split(request):
            return sql("select included_tokens_used||':'||prepaid_tokens_used||':'||credit_spent_subpaise "
                       f"from ai_wallet_reservations where id='{request}'")

        def capacity(brand):
            return sql("select c.daily_remaining||':'||c.cycle_remaining from ai_usage_cycles u "
                       f"cross join lateral wallet_spending_capacity('{brand}',u.id) c where u.brand_id='{brand}'")

        correction_fixture('releases-first')
        first = hold('releases-first', 'widget', 100)
        second = hold('releases-first', 'whatsapp', 100)
        assert complete(first, 10) == 'settled'
        assert complete(second, 40) == 'settled'
        assert split(second) == '40:0:0'
        assert capacity('releases-first') == '20000:20000'

        correction_fixture('paid-first')
        first = hold('paid-first', 'widget', 100)
        second = hold('paid-first', 'whatsapp', 100)
        assert complete(second, 40) == 'settled'
        assert split(second) == '0:40:7960'
        assert capacity('paid-first') == '12040:12040'
        assert sql(f"select settle_funded_ai_usage('{first}',null,null,null)") == 'unknown'
        assert split(second) == '0:40:7960'
        assert sql(f"select reconcile_funded_ai_usage('{first}','paid-first',10,0,10,"
                   "'provider-confirmed-release','test-operator')") == 'settled'
        assert sql(f"select reconcile_funded_ai_usage('{first}','paid-first',10,0,10,"
                   "'provider-confirmed-release','test-operator')") == 'already_reconciled'
        assert complete(second, 40) == 'already_settled'
        assert split(second) == '40:0:0'
        assert capacity('paid-first') == '20000:20000'
        assert sql(f"select count(*)||':'||sum(amount_subpaise) from ai_credit_ledger "
                   f"where reservation_id='{second}'") == '2:0'
        assert sql("select included_used||':'||included_reserved from ai_usage_cycles "
                   "where brand_id='paid-first'") == '50:0'
        assert sql("select available_subpaise||':'||reserved_subpaise from ai_credit_accounts "
                   "where brand_id='paid-first'") == '1000000:0'

        correction_fixture('simultaneous-release')
        first = hold('simultaneous-release', 'widget', 60)
        second = hold('simultaneous-release', 'whatsapp', 40)
        charged = hold('simultaneous-release', 'instagram', 100)
        assert complete(charged, 70) == 'settled'
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            outcomes = list(pool.map(lambda request: complete(request, 20), [first, second] * 6))
        assert outcomes.count('settled') == 2 and outcomes.count('already_settled') == 10
        assert split(charged) == '60:10:1990'
        assert capacity('simultaneous-release') == '18010:18010'
        assert sql("select count(*)||':'||sum(included_tokens)||':'||sum(returned_subpaise) "
                   "from ai_usage_funding_corrections where brand_id='simultaneous-release'") == '2:60:11940'
        assert sql("select available_subpaise||':'||reserved_subpaise from ai_credit_accounts "
                   "where brand_id='simultaneous-release'") == '998010:0'

        correction_fixture('upgrade-boundary')
        first = hold('upgrade-boundary', 'widget', 100)
        charged = hold('upgrade-boundary', 'instagram', 100)
        assert complete(first, 100) == 'settled'
        assert complete(charged, 40) == 'settled'
        sql("update ai_usage_cycles set included_allowance=200 where brand_id='upgrade-boundary'")
        after_upgrade = hold('upgrade-boundary', 'whatsapp', 100)
        assert complete(after_upgrade, 10) == 'settled'
        assert split(charged) == '0:40:7960'
        assert sql("select count(*) from ai_usage_funding_corrections where brand_id='upgrade-boundary'") == '0'

        correction_fixture('grace-boundary')
        first = hold('grace-boundary', 'widget', 100)
        charged = hold('grace-boundary', 'instagram', 100)
        sql(f"update ai_wallet_reservations set grace_reservation=true where id='{charged}'")
        assert complete(charged, 40) == 'settled'
        assert complete(first, 10) == 'settled'
        assert split(charged) == '0:40:7960'
        assert sql("select count(*) from ai_usage_funding_corrections where brand_id='grace-boundary'") == '0'
        assert sql("select has_table_privilege('authenticated', 'ai_usage_funding_corrections','select')") == 'f'
        assert sql("select has_table_privilege('service_role', 'ai_usage_funding_corrections','update')") == 'f'
        migration('20261217214936_recover_funded_groq_receipts.sql')
        correction_fixture('scheduled-groq-recovery')
        hold('scheduled-groq-recovery', 'widget', 100)
        queued = hold('scheduled-groq-recovery', 'instagram', 100)
        assert sql(f"select queue_funded_groq_receipt('{queued}',25,15,40,"
                   "'req_queuedRecovery','chatcmpl-queuedRecovery',200)") == 'settlement_pending'
        for table in ('ai_usage_events', 'ai_wallet_reservations'):
            sql(f"update {table} set created_at=now()-interval '6 minutes' where id='{queued}'")
        sql("update ai_groq_request_receipts set next_settlement_attempt_at=now()-interval '1 minute' "
            f"where reservation_id='{queued}'")
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            recovered = list(pool.map(lambda _: sql(
                "select recover_funded_groq_receipts()->>'recovered'"), range(12)))
        assert recovered.count('1') == 1 and recovered.count('0') == 11
        assert split(queued) == '0:40:7960'
        assert sql(f"select count(*)||':'||sum(amount_subpaise) from ai_credit_ledger "
                   f"where reservation_id='{queued}'") == '1:-7960'
        assert sql(f"select count(*) from ai_usage_reconciliations where reservation_id='{queued}' "
                   "and operator_user_id='automated-groq-recovery'") == '1'
        migration('20261220123624_funded_groq_cost_evidence.sql')
        correction_fixture('groq-cost-contention')
        hold('groq-cost-contention', 'widget', 100)
        cost_receipt = hold('groq-cost-contention', 'instagram', 100)
        contenders = threading.Barrier(12)

        def submit_cost_evidence(index):
            cache_count = index % 2
            contenders.wait(timeout=10)
            try:
                result = sql("set lock_timeout='5s'; select "
                             f"record_funded_groq_usage_with_cost_evidence('{cost_receipt}',25,15,40,"
                             "'req_costContention','chatcmpl-costContention',200,"
                             f"'openai/gpt-oss-20b',{cache_count},false)").splitlines()[-1]
            except subprocess.CalledProcessError as error:
                if 'Conflicting Groq cost evidence' not in error.stderr:
                    raise
                result = 'conflict'
            return cache_count, result

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            submissions = list(pool.map(submit_cost_evidence, range(12)))
        cached_tokens, = [count for count, result in submissions if result == 'settled']
        assert submissions.count((cached_tokens, 'already_settled')) == 5
        assert submissions.count((1 - cached_tokens, 'conflict')) == 6
        assert sql("select response_model||':'||cached_prompt_tokens from ai_groq_request_receipts "
                   f"where reservation_id='{cost_receipt}'") == f'openai/gpt-oss-20b:{cached_tokens}'
        assert sql(f"select count(*)||':'||sum(amount_subpaise) from ai_credit_ledger "
                   f"where reservation_id='{cost_receipt}'") == '1:-7960'
        print('PASS competing Groq cost receipts preserve one evidence record and one exact debit')
        print('PASS twelve competing Groq recovery workers post one debit and one audit record')
        print('PASS concurrent included-first correction, both response orders, recovery, caps, replay and isolation')

        print('PASS live Groq settlement races operator recovery with one debit and consistent evidence')
        print('PASS wallet email outbox: concurrent single claims, tenant owner fence, stable retries, '
              'stale lease rejection and ambiguous expiry review')
        print('PASS wallet alerts: concurrent settled thresholds, owner read, '
              'typed cap and credit denials, reservation safety, replay protection and recovery rearming')
        print('PASS real PostgreSQL: 20 concurrent requests across three channels, '
              '3 funded, no overspend, tenant isolation, settlement release; '
              '20 capped concurrent requests, 4 funded; recharge review blocks concurrent posting')

        sql("""alter table brands add column is_active boolean not null default true;
          alter table billing_subscriptions add column if not exists renewal_charge_review_required boolean not null default false,
            add column if not exists subscription_refund_review_required boolean not null default false;
          create or replace function workspace_team_role(text,text) returns text language sql as
            $$select 'owner' where $1='quantity-owner' and $2 in ('quantity-checkout','quantity-grace')$$;
          insert into brands(id) values('quantity-checkout');
          insert into billing_subscriptions(id,brand_id,plan_version,owner_user_id,paid_until)
            values(gen_random_uuid(),'quantity-checkout','credit-subscription-inr-v1','quantity-owner',now()+interval '1 day');""")
        for name in ('20261208013724_record_verified_wallet_refunds.sql',
                     '20261217092457_reconcile_manual_wallet_refunds_and_disputes.sql',
                     '20261217210314_close_uncredited_manual_wallet_refunds.sql',
                     '20261217211248_fence_uncredited_refund_payment_evidence.sql',
                     '20261218205000_reserve_workspace_owner_recharge.sql',
                     '20261220173500_bind_manual_recharge_credit_units.sql'):
            migration(name)

        def reserve_credit_order(_, brand='quantity-checkout'):
            order_id = uuid.uuid4()
            state = sql("select reserve_workspace_owner_credit_recharge("
                        f"'{brand}','quantity-owner','{order_id}',9950,1791,11741,"
                        "500000,'credit-recharge-inr-test-v1',1800)->>'outcome'")
            return order_id, state

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            orders = list(pool.map(reserve_credit_order, range(12)))
            purchased_order, = [order for order, state in orders if state == 'reserved']
            assert sum(state == 'existing' for _, state in orders) == 11
            sql(f"update ai_wallet_recharges set status='order_created',provider_order_id='order_CreditRace' "
                f"where id='{purchased_order}'")
            captures = list(pool.map(lambda _: sql("select post_verified_wallet_recharge("
                f"'{purchased_order}','quantity-checkout','order_CreditRace','pay_CreditRace',11741,'INR')"), range(12)))
            assert captures.count('posted') == 1 and captures.count('already_posted') == 11, captures
            assert sql(f"select count(*)||':'||sum(units) from ai_credit_unit_ledger "
                       f"where recharge_id='{purchased_order}'") == '1:500000'
            assert sql("select count(*) from ai_credit_ledger where brand_id='quantity-checkout'") == '0'
            sql("select record_verified_wallet_refund("
                f"'{purchased_order}','order_CreditRace','pay_CreditRace','rfnd_CreditRace',11741,11741,'INR',11741)")
            reversals = list(pool.map(lambda _: sql("select reverse_verified_full_wallet_recharge_refund("
                f"'{purchased_order}','quantity-checkout','order_CreditRace','pay_CreditRace','INR',11741,"
                "'quantity-operator')"), range(12)))
            assert reversals.count('reversed') == 1 and reversals.count('already_reversed') == 11, reversals
            assert sql(f"select count(*)||':'||sum(units) from ai_credit_unit_ledger "
                       f"where recharge_id='{purchased_order}'") == '2:0'
        print('PASS 12 concurrent credit orders, captures and refunds each preserve one intent and one exact ledger movement')

        def buy_units(suffix, brand='quantity-checkout'):
            identity, outcome = reserve_credit_order(None, brand)
            assert outcome == 'reserved'
            sql(f"update ai_wallet_recharges set provider_order_id='order_{suffix}',status='order_created' where id='{identity}'")
            assert sql("select post_verified_wallet_recharge("
                       f"'{identity}','{brand}','order_{suffix}','pay_{suffix}',11741,'INR')") == 'posted'
            return identity

        earlier_lot = buy_units('EarlierLot')
        migration('20261220175000_reserve_and_settle_purchased_credit_units.sql')
        newer_lot = buy_units('NewerLot')
        sql("""alter table billing_subscriptions add column currency text not null default 'INR';
          alter table billing_subscription_payments add column provider_paid_at timestamptz,
            add column created_at timestamptz not null default now(),add column amount_paise integer default 99900;""")
        migration('20261220180000_project_customer_credit_balance_and_usage.sql')

        def customer_balance(brand='quantity-checkout', actor='quantity-owner'):
            return sql(f"select read_customer_credit_balance('{brand}','{actor}')")

        def customer_usage(brand='quantity-checkout', actor='quantity-owner', days=7):
            return sql("select read_customer_credit_usage("
                       f"'{brand}','{actor}',(now() at time zone 'Asia/Kolkata')::date-{days - 1},"
                       "(now() at time zone 'Asia/Kolkata')::date)")

        def lot_balance(identity):
            return sql(f"select available_units||':'||held_units from ai_purchased_credit_lots where recharge_id='{identity}'")

        assert lot_balance(purchased_order) == '0:0'
        assert lot_balance(earlier_lot) == lot_balance(newer_lot) == '500000:0'
        sql("""insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
          values('quantity-checkout',true,'paid',now()-interval '1 hour',now()+interval '1 day',100,20000000);
          insert into billing_subscription_payments(subscription_id,payment_id,period_start,period_end)
          select id,'pay_TestCycle',now()-interval '1 hour',paid_until from billing_subscriptions where brand_id='quantity-checkout';
          insert into ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance,cycle_kind,source_payment_id,subscription_id)
          select gen_random_uuid(),brand_id,now()-interval '1 hour',paid_until,1000,'paid','pay_TestCycle',id
          from billing_subscriptions where brand_id='quantity-checkout';""")

        unfunded = uuid.uuid4()
        try:
            sql(f"select reserve_ai_usage('{unfunded}','quantity-checkout','widget','model',50,30000000)")
            raise AssertionError('Single-plan request committed without a funding hold')
        except subprocess.CalledProcessError as error:
            assert 'Credit plan usage requires an atomic funded reservation' in error.stderr
        assert sql(f"select count(*) from ai_usage_events where id='{unfunded}'") == '0'

        def reserve_quantity(channel, maximum, brand='quantity-checkout'):
            identity = uuid.uuid4()
            state = sql(f"select reserve_funded_ai_usage('{identity}','{brand}','{channel}',"
                        f"'model',{maximum},30000000,199000000)")
            return identity, state

        earlier_hold, state = reserve_quantity('widget',600)
        assert state == 'allowed'
        concurrent_hold, state = reserve_quantity('whatsapp',800)
        assert state == 'allowed'
        assert lot_balance(earlier_lot) == '499600:400'
        assert sql(f"select settle_funded_ai_usage('{concurrent_hold}',500,50,550)") == 'settled'
        assert lot_balance(earlier_lot) == '499850:0'
        assert sql(f"select settle_funded_ai_usage('{earlier_hold}',90,10,100)") == 'settled'
        assert lot_balance(earlier_lot) == '500000:0'
        assert sql(f"select included_tokens_used||':'||prepaid_tokens_used from ai_wallet_reservations "
                   f"where id='{concurrent_hold}'") == '550:0'
        assert sql(f"select count(*)||':'||sum(units) from ai_purchased_credit_usage_movements "
                   f"where reservation_id='{concurrent_hold}'") == '2:0'
        assert sql(f"select returned_credit_units from ai_usage_funding_corrections "
                   f"where source_reservation_id='{earlier_hold}'") == '150'
        overview = json.loads(customer_balance())
        assert overview['mode'] == 'paid'
        assert overview['totalAvailableCredits'] == '1000.35'
        assert overview['includedCredits']['used'] == '0.65'
        assert overview['purchasedCredits']['available'] == '1000'
        assert any(row['kind'] == 'subscription' and row['amount_paise'] == '99900' for row in overview['billingHistory'])
        assert any(row['kind'] == 'recharge' and row['status'] == 'refunded' for row in overview['billingHistory'])
        assert customer_balance(actor='owner-b') == customer_usage(actor='owner-b') == ''
        assert customer_balance(brand='a',actor='owner-a') == ''
        assert sql("select has_function_privilege('authenticated','read_customer_credit_balance(text,text)','execute')") == 'f'
        assert sql("select has_function_privilege('authenticated','read_customer_credit_usage(text,text,date,date)','execute')") == 'f'

        assert sql("select set_ai_spending_caps('quantity-checkout',1,1,'Asia/Kolkata')") == ''
        cap_denied, state = reserve_quantity('instagram',351)
        assert state == 'daily_spending_cap'
        assert sql(f"select count(*) from ai_usage_events where id='{cap_denied}'") == '0'
        assert sql("select set_ai_spending_caps('quantity-checkout',null,0,'Asia/Kolkata')") == ''
        cap_denied, state = reserve_quantity('instagram',351)
        assert state == 'cycle_spending_cap'
        assert sql(f"select count(*) from ai_usage_events where id='{cap_denied}'") == '0'
        assert sql("select set_ai_spending_caps('quantity-checkout',null,null,'Asia/Kolkata')") == ''

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            quantity_results = list(pool.map(lambda n: reserve_quantity(
                ('widget','whatsapp','instagram')[n % 3], 600000), range(12)))
        winning_hold, = [identity for identity,state in quantity_results if state == 'allowed']
        assert sum(state == 'insufficient_credit' for _,state in quantity_results) == 11, quantity_results
        assert lot_balance(earlier_lot) == '0:500000'
        assert lot_balance(newer_lot) == '400350:99650'
        assert sql(f"select settle_funded_ai_usage('{winning_hold}',null,null,null)") == 'unknown'
        assert lot_balance(earlier_lot) == '0:500000'
        sql("select record_verified_wallet_refund("
            f"'{earlier_lot}','order_EarlierLot','pay_EarlierLot','rfnd_EarlierLot',11741,11741,'INR',11741)")
        reverse_earlier = ("select reverse_verified_full_wallet_recharge_refund("
                           f"'{earlier_lot}','quantity-checkout','order_EarlierLot','pay_EarlierLot','INR',11741,"
                           "'quantity-operator')")
        assert sql(reverse_earlier) == 'insufficient_available_credit'
        during_review = json.loads(customer_balance())
        assert during_review['totalAvailableCredits'] == '0'
        assert during_review['reservedCredits'] == '600'
        assert during_review['purchasedCredits'] == {
            'available':'0','reserved':'599.65','onHold':'400.35','retained':'0'
        }
        assert json.loads(customer_usage())['pendingRequests'] == 1
        assert sql(f"select settle_funded_ai_usage('{winning_hold}',400,1,401)") == 'settled'
        assert sql(f"select settle_funded_ai_usage('{winning_hold}',400,1,401)") == 'already_settled'
        assert lot_balance(earlier_lot) == '499949:0'
        assert lot_balance(newer_lot) == '500000:0'
        assert sql(reverse_earlier) == 'insufficient_available_credit'
        review_denied, state = reserve_quantity('whatsapp',1)
        assert state == 'insufficient_credit'
        assert sql(f"select count(*) from ai_usage_events where id='{review_denied}'") == '0'
        assert sql("select available_subpaise||':'||reserved_subpaise from ai_credit_accounts "
                   "where brand_id='quantity-checkout'") == '0:0'
        assert sql("select count(*) from ai_credit_ledger where brand_id='quantity-checkout'") == '0'
        assert sql("select has_table_privilege('authenticated','ai_purchased_credit_lots','select')") == 'f'
        assert sql("select has_table_privilege('service_role','ai_purchased_credit_usage_movements','update')") == 'f'
        usage = json.loads(customer_usage())
        assert usage['consumedCredits'] == '1.051'
        assert usage['includedCredits'] == '1' and usage['purchasedCredits'] == '0.051'
        assert usage['completedRequests'] == 3 and usage['pendingRequests'] == 0
        assert usage['daily'][0]['credits'] == '1.051'
        assert 'tokens' not in customer_usage().lower() and 'pay_' not in customer_balance()
        print('PASS purchased-credit FIFO, 12 concurrent funding attempts, settlement, correction, caps and spent or held refund fencing')

        sql("""insert into brands(id) values('quantity-grace');
          insert into billing_subscriptions(id,brand_id,plan_version,owner_user_id,paid_until,
            access_started_at,provider_status,last_checked_at,features)
          values(gen_random_uuid(),'quantity-grace','credit-subscription-inr-v1','quantity-owner',
            now()-interval '1 hour',now()-interval '31 days','pending',now(),'["widget","whatsapp","instagram"]');
          insert into billing_subscription_payments(subscription_id,payment_id,period_start,period_end)
          select id,'pay_GraceCycle',now()-interval '31 days',paid_until
          from billing_subscriptions where brand_id='quantity-grace';
          insert into ai_usage_cycles(id,brand_id,cycle_kind,source_payment_id,subscription_id,
            period_start,period_end,included_allowance)
          select gen_random_uuid(),s.brand_id,'paid',p.payment_id,s.id,p.period_start,p.period_end,1000000
          from billing_subscriptions s join billing_subscription_payments p on p.subscription_id=s.id
          where s.brand_id='quantity-grace';
          insert into ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
          select brand_id,true,'paid',access_started_at,paid_until,100,30000
          from billing_subscriptions where brand_id='quantity-grace';""")
        grace_lot = buy_units('GraceLot', 'quantity-grace')
        assert sql("select billing_automated_channel_access('quantity-grace','instagram',199)") == 'allowed'
        assert json.loads(customer_balance(brand='quantity-grace'))['mode'] == 'grace'
        assert json.loads(customer_usage(brand='quantity-grace'))['completedRequests'] == 0
        grace_hold, state = reserve_quantity('instagram',100,'quantity-grace')
        assert state == 'allowed'
        assert sql(f"select included_reserved||':'||purchased_units_reserved from ai_wallet_reservations "
                   f"where id='{grace_hold}' and grace_reservation") == '0:100'
        assert sql(f"select settle_funded_ai_usage('{grace_hold}',3,4,7)") == 'settled'
        assert lot_balance(grace_lot) == '499993:0'
        assert sql("select included_used from ai_usage_cycles where brand_id='quantity-grace'") == '0'
        sql("update billing_subscriptions set paid_until=now()-interval '49 hours' where brand_id='quantity-grace'")
        assert sql("select billing_automated_channel_access('quantity-grace','instagram',199)") == 'channel_not_in_plan'
        expired_hold, state = reserve_quantity('instagram',100,'quantity-grace')
        assert state == 'paid_access_inactive'
        assert sql(f"select count(*) from ai_usage_events where id='{expired_hold}'") == '0'
        assert lot_balance(grace_lot) == '499993:0'
        expired_overview = json.loads(customer_balance(brand='quantity-grace'))
        assert expired_overview['totalAvailableCredits'] == '0'
        assert expired_overview['purchasedCredits']['retained'] == '499.993'
        print('PASS grace funds service using purchased units only and preserves leftovers at expiry')

        sql("""alter table billing_subscriptions
            add column provider_plan_id text,add column provider_subscription_id text,
            add column amount_paise integer,add column consent_version text,
            add column trial_started_at timestamptz,add column attempt_no integer default 1,
            add column max_calls_per_day integer,add column max_tokens_per_day integer,
            add column retry_required boolean default false;
          alter table billing_subscriptions add unique(brand_id);
          create table client_workspace_owners(brand_id text primary key,owner_user_id text);
          insert into brands(id) values('trial-race-a'),('trial-race-b');
          insert into client_workspace_owners values('trial-race-a','trial-owner-a'),('trial-race-b','trial-owner-b');
          create or replace function workspace_team_role(text,text) returns text language sql as
            $$select 'owner' from public.client_workspace_owners where owner_user_id=$1 and brand_id=$2$$;""")
        for name in ('0071_exact_trial_access_window.sql',
                     '20261207122649_bind_subscription_reconciliation_mandate.sql',
                     '20261207193544_verified_business_trial_lifetime_guard.sql',
                     '20261217155022_require_verified_business_for_new_trial_attempts.sql',
                     '20261220181500_bind_scoped_credit_trial_checkout.sql'):
            migration(name)
        sql("""insert into billing_verified_businesses(id) values('791991e2-7c92-4032-b67f-9f4231fb9a65');
          insert into billing_verified_business_workspaces(brand_id,business_id)
          select id,'791991e2-7c92-4032-b67f-9f4231fb9a65' from brands where id like 'trial-race-%';""")

        def reserve_trial(index):
            suffix = ('a', 'b')[index % 2]
            subscription = uuid.uuid4()
            try:
                sql("select reserve_customer_credit_subscription("
                    f"'trial-race-{suffix}','trial-owner-{suffix}','{subscription}','plan_CreditRace',27000)")
            except subprocess.CalledProcessError as error:
                assert 'checkout_pending' in error.stderr or 'subscription_exists' in error.stderr, error.stderr
                return None
            return subscription

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            winner, = [identity for identity in pool.map(reserve_trial, range(12)) if identity]
        assert sql("select count(*) from billing_subscriptions where brand_id like 'trial-race-%'") == '1'
        sql("update billing_subscriptions set provider_subscription_id='sub_CreditRace',provider_status='authenticated' "
            f"where id='{winner}'")
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            assert list(pool.map(lambda _: sql("select start_subscription_trial_for_mandate("
                f"'{winner}','sub_CreditRace')"), range(12))) == [''] * 12
        assert sql("select count(*)||':'||sum(included_allowance) from ai_usage_cycles "
                   f"where subscription_id='{winner}' and cycle_kind='trial'") == '1:27000'
        assert sql("select count(*) from billing_verified_businesses "
                   f"where trial_subscription_id='{winner}' and trial_consumed_at is not null") == '1'
        print('PASS 12 concurrent workspace checkout attempts and 12 authorization replays create one verified trial')

        sql("create table instagram_webhook_events(message_id text primary key)")
        for name in ('0014_add_chat_logs_table.sql', '0016_add_channel_to_chat_logs.sql',
                     '0028_add_channel_message_inbox.sql', '20261220200000_attribute_credit_usage_to_chat_operations.sql',
                     '20261221030748_resolve_funded_chat_replays_before_limits.sql'):
            migration(name)
        trial_brand = sql(f"select brand_id from billing_subscriptions where id='{winner}'")
        chat_operation = uuid.uuid4()

        def reserve_chat_attempt(_):
            request_id = uuid.uuid4()
            result = sql("select reserve_funded_chat_usage("
                         f"'{request_id}','{trial_brand}','widget','model',1500,100000,199000000,"
                         f"'{chat_operation}','customer',1)")
            return request_id, result

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            chat_results = list(pool.map(reserve_chat_attempt, range(12)))
        primary, = [identity for identity, state in chat_results if state == 'allowed']
        assert sum(state == 'duplicate' for _, state in chat_results) == 11
        assert sql(f"select count(*) from ai_usage_events where brand_id='{trial_brand}'") == '1'
        assert sql(f"select included_reserved from ai_usage_cycles where subscription_id='{winner}'") == '1500'
        assert sql(f"select settle_funded_ai_usage('{primary}',80,20,100)") == 'settled'
        assert sql(f"select included_used||':'||included_reserved from ai_usage_cycles where subscription_id='{winner}'") == '100:0'
        print('PASS 12 concurrent copies of one chat attempt consume one daily hold and one wallet reservation')

        def today_usage(brand=None):
            where = "where usage_day=(now() at time zone 'Asia/Kolkata')::date"
            if brand:
                where += f" and brand_id='{brand}'"
            else:
                where += (" and not (brand_id='teviq' and exists(select 1 from ai_trial_limits "
                          "where brand_id='teviq' and access_mode='internal'))")
            return int(sql(f"select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) from ai_usage_events {where}"))

        def check_replays_at_limit(limit):
            operation = uuid.uuid4()
            first = uuid.uuid4()
            copies = [uuid.uuid4() for _ in range(11)]
            model_maximum = 1500
            workspace_total = today_usage(trial_brand)
            global_total = today_usage()
            workspace_cap = workspace_total + model_maximum if limit == 'brand_limit' else 30000
            global_cap = global_total + model_maximum if limit == 'global_limit' else 100000000
            sql(f"update ai_trial_limits set max_tokens_per_day={workspace_cap} where brand_id='{trial_brand}'")

            def request(identity, operation_id=operation):
                return ("select reserve_funded_chat_usage("
                        f"'{identity}','{trial_brand}','widget','model',{model_maximum},{global_cap},"
                        f"199000000,'{operation_id}','customer',1);")

            label = 'wallet-test-retry-' + limit
            psql = [str(BIN / 'psql'), '-h', str(socket), '-p', '55439', '-d', 'postgres',
                    '-XqAt', '-v', 'ON_ERROR_STOP=1']
            with subprocess.Popen(psql, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as holder:
                holder.stdin.write("begin; do $$ begin perform pg_advisory_xact_lock(71224701); end $$;\n"
                                   "select 'usage gate held';\n")
                holder.stdin.flush()
                assert holder.stdout.readline().strip() == 'usage gate held'
                with concurrent.futures.ThreadPoolExecutor(max_workers=len(copies)) as pool:
                    waiting = [pool.submit(sql, f"set lock_timeout='10s'; set application_name='{label}'; "
                                                + request(identity)) for identity in copies]
                    try:
                        deadline = time.monotonic() + 5
                        while time.monotonic() < deadline:
                            count = int(sql("select count(*) from pg_stat_activity "
                                            f"where application_name='{label}' and wait_event='advisory'"))
                            if count == len(copies):
                                break
                            time.sleep(0.03)
                        else:
                            raise AssertionError(f'Expected every retry to wait on the admission lock: {label}')
                        holder.stdin.write(request(first) + '\n')
                        holder.stdin.flush()
                        assert holder.stdout.readline().strip() == 'allowed'
                    finally:
                        holder.stdin.write('commit;\n')
                        holder.stdin.flush()
                    results = [future.result().splitlines()[-1] for future in waiting]
                holder.stdin.close()
                assert holder.wait(timeout=5) == 0
            assert results == ['duplicate'] * len(copies), (limit, results)
            assert sql(request(uuid.uuid4(), uuid.uuid4())) == limit
            assert sql(f"select count(*) from ai_wallet_reservations where chat_operation_id='{operation}'") == '1'
            assert sql("select count(*) from ai_usage_events where id in "
                       f"({','.join(repr(str(identity)) for identity in copies)})") == '0'
            assert sql(f"select settle_funded_ai_usage('{first}',95,5,100)") == 'settled'
            assert sql(f"select settle_funded_ai_usage('{first}',95,5,100)") == 'already_settled'
            assert sql(f"select included_reserved from ai_usage_cycles where subscription_id='{winner}'") == '0'

        for limit in ('brand_limit', 'global_limit'):
            check_replays_at_limit(limit)
        print('PASS chat retries at both daily caps resolve as duplicate and settle once')

        sql("""insert into public.brands(id)
          select 'load-legacy-'||n from generate_series(1,300) n;
          insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,status,
            reserved_tokens,prompt_tokens,completion_tokens,total_tokens)
          select gen_random_uuid(),b.id,(now() at time zone 'Asia/Kolkata')::date,
            'widget','model','completed',100,70,10,80
          from public.brands b cross join generate_series(1,30)
          where b.id like 'load-legacy-%';
          do $fixture$
          declare
            workspace text;
            owner_id text;
            business uuid;
            subscription uuid;
            mandate text;
          begin
            for n in 1..12 loop
              workspace := 'load-credit-'||n;
              owner_id := 'load-owner-'||n;
              business := gen_random_uuid();
              subscription := gen_random_uuid();
              mandate := 'sub_LoadTrial'||n;
              insert into public.brands(id) values(workspace);
              insert into public.client_workspace_owners values(workspace,owner_id);
              insert into public.billing_verified_businesses(id) values(business);
              insert into public.billing_verified_business_workspaces(brand_id,business_id) values(workspace,business);
              perform public.reserve_customer_credit_subscription(workspace,owner_id,subscription,'plan_CreditRace',27000);
              update public.billing_subscriptions set provider_subscription_id=mandate,provider_status='authenticated'
                where id=subscription;
              perform public.start_subscription_trial_for_mandate(subscription,mandate);
            end loop;
          end $fixture$;""")
        before_load = today_usage()
        shared_limit = before_load + 18000

        def reserve_load_request(index):
            identity, operation = uuid.uuid4(), uuid.uuid4()
            workspace = f"load-credit-{index % 12 + 1}"
            channel = ('widget', 'whatsapp', 'instagram')[index // 12]
            started = time.perf_counter()
            result = sql("select reserve_funded_chat_usage("
                         f"'{identity}','{workspace}','{channel}','model',1500,{shared_limit},"
                         f"199000000,'{operation}','customer',1);")
            return identity, result, (time.perf_counter() - started) * 1000

        with concurrent.futures.ThreadPoolExecutor(max_workers=36) as pool:
            load_results = list(pool.map(reserve_load_request, range(36)))
        funded = [identity for identity, outcome, _ in load_results if outcome == 'allowed']
        assert len(funded) == 12
        assert sum(outcome == 'global_limit' for _, outcome, _ in load_results) == 24, load_results
        assert today_usage() == shared_limit
        assert sql("select count(*) from ai_usage_events where brand_id like 'load-credit-%'") == '12'
        assert sql("select count(*)||':'||sum(included_reserved) from ai_wallet_reservations "
                   "where brand_id like 'load-credit-%'") == '12:18000'

        def settle_load_request(item):
            index, identity = item
            if index < 6:
                return sql(f"select settle_funded_ai_usage('{identity}',500,125,625);")
            return sql(f"select settle_funded_ai_usage('{identity}',null,null,null);")

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            settled = list(pool.map(settle_load_request, enumerate(funded)))
        assert settled == ['settled'] * 6 + ['unknown'] * 6
        assert today_usage() == before_load + 12750
        assert sql("select sum(included_used)||':'||sum(included_reserved) from ai_usage_cycles "
                   "where brand_id like 'load-credit-%'") == '3750:9000'
        assert sql("select count(*) from ai_purchased_credit_usage_movements m "
                   "join ai_wallet_reservations r on r.id=m.reservation_id "
                   "where r.brand_id like 'load-credit-%'") == '0'
        assert sql("select count(*) from ai_credit_ledger where brand_id like 'load-credit-%'") == '0'
        elapsed = round(statistics.median(elapsed for _, _, elapsed in load_results), 2)
        print('PASS 36 concurrent credit requests across 12 workspaces and three channels over 9,000 prior events: '
              f'12 funded, 24 globally capped, 6 settled, 6 held; local median admission call {elapsed} ms')

        sql("""create function public.erase_customer_support_records(text,text,boolean)
          returns jsonb language sql as $$select '{}'::jsonb$$;""")
        migration('20261220203000_fence_widget_request_replays.sql')
        request = uuid.uuid4()
        visitor = f"widget_{uuid.uuid4()}"
        expiry = sql("select date_trunc('second',now())+interval '1 hour'")
        claim = ("select public.claim_widget_chat_operation("
                 f"'{trial_brand}','{visitor}','{request}',repeat('a',64),'{expiry}')")
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            widget_claims = [json.loads(body) for body in pool.map(lambda _: sql(claim), range(12))]
        widget_operation, = [body['id'] for body in widget_claims if body['state'] == 'started']
        assert sum(body['state'] == 'processing' for body in widget_claims) == 11
        finish = ("select public.finish_widget_chat_operation("
                  f"'{widget_operation}','{trial_brand}','{visitor}',"
                  "jsonb_build_object('reply','Test reply'),200)")
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            completions = list(pool.map(lambda _: sql(finish), range(12)))
        assert completions.count('t') == 1 and completions.count('f') == 11
        assert json.loads(sql(claim)) == {'state': 'completed', 'status': 200, 'body': {'reply':'Test reply'}}
        print('PASS 12 concurrent Website request claims and completions preserve one operation and response')
    except subprocess.CalledProcessError as error:
        if error.stderr:
            print(error.stderr)
        raise
    finally:
        command(str(BIN / 'pg_ctl'), '-D', str(data), '-m', 'immediate', '-w', 'stop')
