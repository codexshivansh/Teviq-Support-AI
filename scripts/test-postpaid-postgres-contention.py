"""Verify the dormant postpaid journal on a fresh native PostgreSQL cluster."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import json
import os
import subprocess
import tempfile
from time import monotonic, sleep
from uuid import uuid4


MIGRATIONS = Path(__file__).resolve().parents[1] / 'supabase' / 'migrations'
BIN = Path(os.environ.get('TEVIQ_PG_BIN', '/opt/homebrew/opt/postgresql@17/bin'))


def command(executable, *args, input_text=None):
    return subprocess.run([str(BIN / executable), *args], input=input_text,
                          text=True, check=True, capture_output=True, timeout=25).stdout.strip()


with tempfile.TemporaryDirectory(prefix='teviq-test-postpaid-', dir='/tmp') as directory:
    data = str(Path(directory) / 'db')
    socket = str(Path(directory) / 'socket')
    Path(socket).mkdir()
    command('initdb', '-D', data, '-A', 'trust', '--no-instructions')
    command('pg_ctl', '-D', data, '-l', str(Path(directory) / 'server.log'), '-o',
            f"-k {socket} -p 55439 -F -c listen_addresses=''", '-w', 'start')
    try:
        def sql(query):
            return command('psql', '-h', socket, '-p', '55439', '-d', 'postgres',
                           '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-c', query)

        def denied(query, message):
            try:
                sql(query)
            except subprocess.CalledProcessError as error:
                assert message in error.stderr, error.stderr
            else:
                raise AssertionError('Unexpected successful database write or read')

        sql('''create role anon; create role authenticated; create role service_role bypassrls;
          create table public.brands(id text primary key, is_active boolean default true);''')
        for name in ('0027_add_ai_trial_usage.sql', '0031_add_ai_access_modes.sql',
                     '0040_subscription_trials.sql', '0042_atomic_workspace_ownership.sql',
                     '0064_wallet_usage_foundation.sql', '0065_subscription_usage_cycles.sql'):
            sql((MIGRATIONS / name).read_text())
        sql('''alter table public.billing_subscription_payments add column provider_paid_at timestamptz,
            add column provider_subscription_id text;
          alter table public.billing_subscriptions add column renewal_charge_review_required boolean not null default false;
          alter table public.billing_subscriptions add column subscription_refund_review_required boolean not null default false;''')
        sql((MIGRATIONS / '20261221135000_postpaid_consent_and_exposure.sql').read_text())

        def seed(brand, owner=None, cycle_kind='paid', verified=True, end="now()+interval '1 hour'", *,
                 currency='INR', amount_minor=99900):
            owner = owner or f'owner-{brand}'
            subscription = str(uuid4())
            cycle = str(uuid4())
            sql(f'''insert into public.brands(id) values ('{brand}');
              insert into public.client_workspace_owners(owner_user_id,brand_id) values ('{owner}','{brand}');
              insert into public.billing_subscriptions
                (id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
                  amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,provider_status,paid_until)
              values ('{subscription}','{brand}','{owner}','fixture','fixture','sub_{brand}',{amount_minor},'{currency}',
                '["widget","whatsapp","instagram"]',30,30000,'fixture','active',{end});
              insert into public.billing_subscription_payments
                (payment_id,invoice_id,subscription_id,provider_subscription_id,
                  period_start,period_end,amount_paise,provider_paid_at)
              values ('pay_{brand}','inv_{brand}','{subscription}','sub_{brand}',now()-interval '2 hours',{end},{amount_minor},
                {"now()-interval '1 hour'" if verified else 'null'});
              insert into public.ai_trial_limits (brand_id,enabled,access_mode,starts_at,ends_at)
              values ('{brand}',true,'paid',now()-interval '2 hours',{end});
              insert into public.ai_usage_cycles
                (id,brand_id,subscription_id,period_start,period_end,included_allowance,cycle_kind,source_payment_id)
              values ('{cycle}','{brand}','{subscription}',now()-interval '2 hours',{end},1000,'{cycle_kind}','pay_{brand}');''')
            return (brand, owner, subscription, cycle)

        def as_service(expression):
            return sql(f'set role service_role; select {expression}')

        def record(fixture, consent_id, digest, *, cap=10, currency='INR', actor=None, rate=(7, 1000), version='fixture-v1'):
            brand, owner, _, cycle = fixture
            return as_service(f"public.record_postpaid_usage_consent('{consent_id}','{brand}','{actor or owner}',"
                              f"'{cycle}','{currency}','{version}',{rate[0]},{rate[1]},{cap},'terms-v1','{digest}',"
                              f"(select period_end from public.ai_usage_cycles where id='{cycle}'))")

        def bind(fixture, consent_id, digest, *, cap=10, currency='INR', version='fixture-v1'):
            brand, owner, _, cycle = fixture
            return as_service(f"public.bind_postpaid_usage_authorization('{consent_id}','{brand}','{owner}',"
                              f"'{currency}','{version}',{cap},'{digest}',(select period_end "
                              f"from public.ai_usage_cycles where id='{cycle}'))")

        def reserve(brand, consent_id, reservation_id, tokens, *, currency='INR', rate='fixture-v1'):
            return as_service(f"public.reserve_postpaid_usage('{reservation_id}','{brand}','{consent_id}',"
                              f"'{currency}','{rate}',{tokens})")

        def finalize(brand, consent_id, reservation_id, tokens, evidence):
            return as_service(f"public.finalize_postpaid_usage('{reservation_id}','{brand}',"
                              f"'{consent_id}',{tokens},'{evidence}')")

        def revoke(brand, consent_id, actor):
            return as_service(f"public.revoke_postpaid_usage_consent('{consent_id}','{brand}','{actor}')")

        def totals(consent_id):
            return sql(f"select reserved_tokens,accrued_tokens from public.ai_postpaid_consents where id='{consent_id}'")

        def concurrent_after(statement, expected, competing_action, competing_identifier):
            with ThreadPoolExecutor(max_workers=1) as workers:
                transaction = subprocess.Popen(
                    [str(BIN / 'psql'), '-h', socket, '-p', '55439', '-d', 'postgres',
                     '-X', '-qAt', '-v', 'ON_ERROR_STOP=1'],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                try:
                    transaction.stdin.write(f'begin; set local role service_role; select {statement};\n')
                    transaction.stdin.flush()
                    assert transaction.stdout.readline().strip() == expected
                    pending = workers.submit(competing_action)
                    deadline = monotonic() + 5
                    while sql(f"select exists(select from pg_stat_activity where pid<>pg_backend_pid() "
                              f"and wait_event_type='Lock' and query like '%{competing_identifier}%')") != 't':
                        assert monotonic() < deadline and not pending.done(), 'Expected a waiting database session'
                        sleep(0.03)
                    _, error = transaction.communicate('commit;\n', timeout=8)
                    assert transaction.returncode == 0, error
                    return pending.result(timeout=8)
                finally:
                    if transaction.poll() is None:
                        transaction.terminate()
                        transaction.communicate(timeout=8)

        a = seed('a')
        b = seed('b')
        expired = seed('expired', end="now()-interval '1 hour'")
        trial = seed('trial', cycle_kind='trial')
        unverified = seed('unverified', verified=False)
        ids = [str(uuid4()) for _ in range(10)]
        consent_a, consent_b, hold_a, smaller_hold, replacement = ids[:5]

        assert record(expired, str(uuid4()), 'd' * 64) == 'unavailable'
        assert record(trial, str(uuid4()), 'e' * 64) == 'unavailable'
        assert record(unverified, str(uuid4()), 'f' * 64) == 'unavailable'
        assert record(a, consent_a, 'a' * 64, actor=b[1]) == 'unavailable'
        assert record(a, consent_a, 'a' * 64, currency='USD') == 'unavailable'
        assert record(a, consent_a, 'a' * 64) == 'recorded'
        assert record(a, consent_a, 'a' * 64) == 'already_recorded'
        assert record(a, consent_a, 'a' * 64, cap=11) == 'conflict'
        assert record(a, replacement, '9' * 64) == 'unavailable'
        assert reserve('a', consent_a, hold_a, 1) == 'unavailable'
        assert bind(a, consent_a, 'b' * 64, cap=11) == 'conflict'
        assert bind(a, consent_a, 'b' * 64) == 'verified'
        assert bind(a, consent_a, 'b' * 64) == 'already_verified'
        assert bind(a, consent_a, 'c' * 64) == 'conflict'
        assert reserve('b', consent_a, hold_a, 1) == 'unavailable'
        assert reserve('a', consent_a, hold_a, 1, rate='fixture-v2') == 'conflict'
        assert reserve('a', consent_a, hold_a, 1429) == 'cap_exceeded'
        assert reserve('a', consent_a, hold_a, 1428) == 'reserved'
        assert reserve('a', consent_a, hold_a, 1428) == 'already_reserved'
        assert reserve('a', consent_a, hold_a, 1427) == 'conflict'
        assert reserve('a', consent_a, smaller_hold, 1) == 'cap_exceeded'
        assert finalize('a', consent_a, hold_a, 1429, '1' * 64) == 'conflict'
        assert finalize('b', consent_a, hold_a, 0, '1' * 64) == 'unavailable'
        assert finalize('a', consent_a, hold_a, 0, '') == 'unavailable'
        assert totals(consent_a) == '1428|0'
        assert finalize('a', consent_a, hold_a, 428, '1' * 64) == 'settled'
        assert finalize('a', consent_a, hold_a, 428, '1' * 64) == 'already_finalized'
        assert finalize('a', consent_a, hold_a, 429, '1' * 64) == 'conflict'
        assert reserve('a', consent_a, hold_a, 1428) == 'already_finalized'
        assert reserve('a', consent_a, smaller_hold, 100) == 'reserved'
        denied(f"set role service_role; select public.finalize_postpaid_usage('{smaller_hold}','a',"
               f"'{consent_a}',10,'{'1' * 64}')", 'duplicate key')
        assert totals(consent_a) == '100|428'

        sql("update public.client_workspace_owners set owner_user_id='successor-a' where brand_id='a'")
        assert reserve('a', consent_a, str(uuid4()), 1) == 'unavailable'
        assert revoke('a', consent_a, a[1]) == 'unavailable'
        assert revoke('a', consent_a, 'successor-a') == 'revoked'
        assert revoke('a', consent_a, 'successor-a') == 'already_revoked'
        assert finalize('a', consent_a, smaller_hold, 0, '2' * 64) == 'released'
        assert finalize('a', consent_a, smaller_hold, 0, '2' * 64) == 'already_finalized'
        assert totals(consent_a) == '0|428'

        next_cycle = str(uuid4())
        sql(f'''update public.ai_usage_cycles set period_end=now()-interval '1 second' where id='{a[3]}';
          update public.billing_subscription_payments set period_end=now()-interval '1 second' where payment_id='pay_a';
          update public.billing_subscriptions set paid_until=now()+interval '10 hours' where id='{a[2]}';
          insert into public.billing_subscription_payments
            (payment_id,invoice_id,subscription_id,period_start,period_end,amount_paise,provider_paid_at)
          values ('pay_a_next','inv_a_next','{a[2]}',now()-interval '1 second',now()+interval '10 hours',99900,now());
          insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,included_allowance,
            cycle_kind,source_payment_id)
          values ('{next_cycle}','a','{a[2]}',now()-interval '1 second',now()+interval '10 hours',1000,'paid','pay_a_next');''')
        assert record(('a', 'successor-a', a[2], next_cycle), replacement, '9' * 64) == 'unavailable'

        assert record(b, consent_b, '3' * 64, cap=7) == 'recorded'
        assert bind(b, consent_b, '4' * 64, cap=7) == 'verified'
        assert reserve('b', consent_b, hold_a, 1428) == 'conflict'
        repeated_hold = str(uuid4())
        with ThreadPoolExecutor(max_workers=12) as workers:
            repeated = list(workers.map(lambda _: reserve('b', consent_b, repeated_hold, 100), range(24)))
            assert repeated.count('reserved') == 1 and repeated.count('already_reserved') == 23, repeated
            distinct = list(workers.map(lambda _: reserve('b', consent_b, str(uuid4()), 100), range(24)))
            assert distinct.count('reserved') == 9 and distinct.count('cap_exceeded') == 15, distinct
            settled = list(workers.map(lambda _: finalize('b', consent_b, repeated_hold, 15, '5' * 64), range(24)))
            assert settled.count('settled') == 1 and settled.count('already_finalized') == 23, settled
        assert totals(consent_b) == '900|15'
        for flag in ('review_required', 'renewal_charge_review_required', 'subscription_refund_review_required'):
            sql(f"update public.billing_subscriptions set {flag}=true where brand_id='b'")
            assert reserve('b', consent_b, str(uuid4()), 1) == 'unavailable'
            sql(f"update public.billing_subscriptions set {flag}=false where brand_id='b'")
        for changed_terms in ("provider_subscription_id='sub_replacement'", 'amount_paise=100000'):
            sql(f"update public.billing_subscriptions set {changed_terms} where brand_id='b'")
            assert reserve('b', consent_b, str(uuid4()), 1) == 'unavailable'
            sql("update public.billing_subscriptions set provider_subscription_id='sub_b',amount_paise=99900 where brand_id='b'")
        sql("update public.ai_trial_limits set enabled=false where brand_id='b'")
        assert reserve('b', consent_b, str(uuid4()), 1) == 'unavailable'
        sql("update public.ai_trial_limits set enabled=true,ends_at=now() where brand_id='b'")
        assert reserve('b', consent_b, str(uuid4()), 1) == 'unavailable'
        sql("delete from public.ai_trial_limits where brand_id='b'")
        assert reserve('b', consent_b, str(uuid4()), 1) == 'unavailable'

        c, d = seed('c'), seed('d')
        consent_c, consent_d, held_after_revoke, hold_before_revoke = ids[5:9]
        assert record(c, consent_c, '6' * 64) == 'recorded'
        assert bind(c, consent_c, '7' * 64) == 'verified'
        assert concurrent_after(f"public.revoke_postpaid_usage_consent('{consent_c}','c','{c[1]}')", 'revoked',
                                lambda: reserve('c', consent_c, held_after_revoke, 100), held_after_revoke) == 'unavailable'
        assert totals(consent_c) == '0|0'
        assert record(d, consent_d, '8' * 64) == 'recorded'
        assert bind(d, consent_d, '9' * 64) == 'verified'
        assert concurrent_after(f"public.reserve_postpaid_usage('{hold_before_revoke}','d','{consent_d}',"
                                "'INR','fixture-v1',100)", 'reserved',
                                lambda: revoke('d', consent_d, d[1]), consent_d) == 'revoked'
        assert totals(consent_d) == '100|0'
        assert finalize('d', consent_d, hold_before_revoke, 25, '0' * 64) == 'settled'
        assert totals(consent_d) == '0|25'

        large = seed('large')
        large_consent, large_hold = ids[9], str(uuid4())
        limit = 9_223_372_036_854_775_807
        assert record(large, large_consent, 'c' * 64, cap=limit, rate=(limit, limit)) == 'recorded'
        assert bind(large, large_consent, 'd' * 64, cap=limit) == 'verified'
        assert reserve('large', large_consent, large_hold, limit) == 'reserved'
        assert reserve('large', large_consent, str(uuid4()), 1) == 'cap_exceeded'
        assert finalize('large', large_consent, large_hold, limit, 'a' * 64) == 'settled'
        assert totals(large_consent) == f'0|{limit}'

        denied('set role service_role; select * from public.ai_postpaid_consents', 'permission denied')
        denied('set role authenticated; select * from public.ai_postpaid_reservations', 'permission denied')
        denied(f"set role anon; select public.revoke_postpaid_usage_consent('{consent_b}','b','{b[1]}')",
               'permission denied')
        print('PASS native postpaid consent, verified paid-cycle and provider binding, exposure cap, recovery and concurrency')

        before_tariff = seed('preexisting-tariff')
        before_consent, before_hold = str(uuid4()), str(uuid4())
        assert record(before_tariff, before_consent, '8c' * 32) == 'recorded'
        assert bind(before_tariff, before_consent, '9c' * 32) == 'verified'
        assert reserve(before_tariff[0], before_consent, before_hold, 50) == 'reserved'

        sql('create schema teviq_billing_private; revoke all on schema teviq_billing_private from public, anon, authenticated, service_role;')
        sql((MIGRATIONS / '20261221144156_enforce_regional_postpaid_tariffs.sql').read_text())

        try:
            reserve(before_tariff[0], before_consent, str(uuid4()), 1)
        except subprocess.CalledProcessError as error:
            assert 'postpaid_tariff_unavailable' in error.stderr
        else:
            raise AssertionError('Historical tariff admitted new exposure')
        assert totals(before_consent) == '50|0'
        assert reserve(before_tariff[0], before_consent, before_hold, 50) == 'already_reserved'
        assert revoke(before_tariff[0], before_consent, before_tariff[1]) == 'revoked'
        assert finalize(before_tariff[0], before_consent, before_hold, 35, 'ad' * 32) == 'settled'
        assert totals(before_consent) == '0|35'

        # The legacy subscription table is INR-only. Emulate the future USD
        # paid-cycle schema in this disposable cluster, without a rollout.
        sql('alter table public.billing_subscriptions drop constraint billing_subscriptions_currency_check')
        offers = json.loads(subprocess.check_output(['node', '-e', """
          const { getRegionalCreditOffer, getRegionalCreditRechargeVersion } = require('./services/creditBillingCatalog.service');
          const markets = [['india', 'credit-recharge-inr-v2'], ['international', 'credit-recharge-usd-v1']];
          process.stdout.write(JSON.stringify(markets.map(([market, version]) => ({
            subscription: getRegionalCreditOffer(market).subscription,
            recharge: getRegionalCreditRechargeVersion(market, version)
          }))));
        """], cwd=MIGRATIONS.parents[1], text=True))
        for offer, tokens, consent_digest, authorization_digest in zip(
            offers, (50, 2506), ('ac', 'ba'), ('ab', 'bc')
        ):
            recharge = offer['recharge']
            currency, version, price = recharge['currency'], recharge['version'], recharge['amountMinor']
            token_quantity = recharge['priceQuantity'] * 1000
            workspace = seed(f'regional-{currency.lower()}', currency=currency,
                             amount_minor=offer['subscription']['amountMinor'])
            consent, hold = str(uuid4()), str(uuid4())
            for wrong_version, wrong_rate in ((version, (price - 1, token_quantity)),
                                               (version, (price, token_quantity + 1)),
                                               ('unapproved-v1', (price, token_quantity))):
                try:
                    record(workspace, consent, consent_digest * 32, cap=1, currency=currency,
                           rate=wrong_rate, version=wrong_version)
                except subprocess.CalledProcessError as error:
                    assert 'postpaid_tariff_unavailable' in error.stderr
                else:
                    raise AssertionError(f'Unapproved tariff accepted for {currency}')

            assert record(workspace, consent, consent_digest * 32, cap=1, currency=currency,
                          rate=(price, token_quantity), version=version) == 'recorded'
            assert bind(workspace, consent, authorization_digest * 32, cap=1,
                        currency=currency, version=version) == 'verified'
            assert reserve(workspace[0], consent, hold, tokens + 1, currency=currency, rate=version) == 'cap_exceeded'
            assert reserve(workspace[0], consent, hold, tokens, currency=currency, rate=version) == 'reserved'
        print('PASS native INR and USD tariff binding, fractional cap and historical recovery')

    finally:
        command('pg_ctl', '-D', data, '-m', 'immediate', '-w', 'stop')
