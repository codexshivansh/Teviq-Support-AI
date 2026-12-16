"""Run paid-upgrade concurrency checks on a private, disposable PostgreSQL server."""
import os
import secrets
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
BIN = Path(os.environ.get("TEVIQ_PG_BIN", "/opt/homebrew/opt/postgresql@17/bin"))


def run(binary, *args, input_text=None):
    return subprocess.run(
        [str(BIN / binary), *args],
        input=input_text, text=True, capture_output=True, check=True, timeout=35,
    ).stdout.strip()


with TemporaryDirectory(prefix="teviq-test-upgrades-", dir="/tmp") as directory:
    temp = Path(directory)
    data = str(temp / "data")
    socket = str(temp / "socket")
    Path(socket).mkdir()
    port = str(49152 + secrets.randbelow(12000))
    run("initdb", "-D", data, "-A", "trust", "--no-instructions")
    run("pg_ctl", "-D", data, "-l", str(temp / "postgres.log"),
        "-o", f"-k {socket} -p {port} -c listen_addresses=''", "-w", "start")
    try:
        def sql(query):
            return run("psql", "-h", socket, "-p", port, "-d", "postgres",
                       "-XqAt", "-v", "ON_ERROR_STOP=1", input_text=query)

        sql("""
          create role anon;
          create role authenticated;
          create role service_role;
          create table billing_subscriptions (
            id uuid primary key, brand_id text unique, owner_user_id text,
            paid_until timestamptz, access_started_at timestamptz,
            provider_subscription_id text, provider_plan_id text, provider_status text,
            plan_version text, amount_paise integer, currency text,
            cancel_requested_at timestamptz, cancelled_at timestamptz,
            review_required boolean default false, renewal_charge_review_required boolean default false,
            subscription_refund_review_required boolean default false, last_checked_at timestamptz,
            provider_start_at timestamptz, trial_ends_at timestamptz, features jsonb default '["widget"]',
            max_calls_per_day integer default 30, max_tokens_per_day integer default 30000
          );
          create table billing_subscription_payments (
            payment_id text primary key, subscription_id uuid references billing_subscriptions(id),
            provider_subscription_id text, period_start timestamptz, period_end timestamptz, amount_paise integer
          );
          create table billing_mandate_replacements (
            id uuid primary key, subscription_id uuid references billing_subscriptions(id),
            activated_at timestamptz, closed_at timestamptz, provider_subscription_id text
          );
          create table ai_trial_limits (
            brand_id text primary key, enabled boolean, access_mode text, starts_at timestamptz, ends_at timestamptz,
            max_calls_per_day integer, max_tokens_per_day integer
          );
          create table ai_usage_cycles (
            id uuid primary key default gen_random_uuid(), brand_id text, subscription_id uuid,
            source_payment_id text, cycle_kind text, period_start timestamptz, period_end timestamptz,
            included_allowance bigint, included_used bigint, included_reserved bigint
          );
          create function subscription_token_allowance(plan text, trial boolean)
          returns bigint language sql immutable as $$
            select case plan when 'starter-test-v1' then 1000000 when 'standard-test-v1' then 3000000 end
          $$;
        """)
        for file in ("20261216162647_paid_upgrade_quote_evidence.sql",
                     "20261216192236_fence_paid_upgrade_confirmation.sql",
                     "20261216192748_bind_verified_paid_upgrade_mandate.sql",
                     "20261216193243_record_verified_upgrade_authorization.sql",
                     "20261216194105_verify_paid_upgrade_predecessor_hold.sql",
                     "20261216194707_recover_aborted_paid_upgrade.sql",
                     "20261216195713_bind_paid_upgrade_proration_checkout.sql",
                     "20261216200703_record_paid_upgrade_proration_webhooks.sql",
                     "20261216201454_apply_verified_paid_upgrade_atomically.sql",
                     "20261216202319_recover_paid_upgrades_in_background.sql",
                     "20261216203439_reconcile_paid_upgrade_financial_reviews.sql"):
            sql((ROOT / "supabase/migrations" / file).read_text())

        def fixture(brand, count):
            subscription = uuid4()
            sql(f"""
              insert into billing_subscriptions values (
                '{subscription}','{brand}','owner',now()+interval '15 days',now()-interval '20 days',
                'sub_Starter','plan_Starter','active','starter-test-v1',99900,'INR'
              );
              insert into billing_subscription_payments
              select 'pay_{brand}',id,provider_subscription_id,paid_until-interval '30 days',paid_until,99900
              from billing_subscriptions where id='{subscription}';
            """)
            quotes = [uuid4() for _ in range(count)]
            for quote in quotes:
                sql(f"select record_paid_upgrade_quote('{quote}','{brand}','owner',"
                    "'standard-test-v1',249900,'INR','fixture',0);")
            return subscription, quotes

        def confirm(quote, brand):
            try:
                return sql(f"select (confirm_paid_upgrade_quote('{quote}','{brand}','owner',"
                           f"'plan_Standard','paid-upgrade-v1',"
                           f"(select total_paise from billing_paid_upgrade_quotes where id='{quote}'),"
                           "'INR','fixture',0)).quote_id;")
            except subprocess.CalledProcessError as error:
                if "paid_upgrade_already_in_progress" not in error.stderr and "paid_upgrade_quote_stale" not in error.stderr:
                    raise
                return "blocked"

        _, quotes = fixture("upgrade", 16)
        with ThreadPoolExecutor(max_workers=16) as pool:
            confirmations = list(pool.map(lambda quote: confirm(quote, "upgrade"), quotes))
        winners = [result for result in confirmations if result != "blocked"]
        assert len(winners) == 1, confirmations
        winner = winners[0]
        with ThreadPoolExecutor(max_workers=16) as pool:
            claims = list(pool.map(
                lambda _: sql(f"select claim_paid_upgrade_mandate_creation('{winner}','upgrade','owner');"),
                range(16),
            ))
        assert claims.count("claimed") == 1 and claims.count("already_claimed") == 15, claims

        # Use database timestamps and the same evidence RPCs as the service.
        sql(f"""
          select bind_paid_upgrade_mandate(q.id,'upgrade','owner','sub_Replacement','plan_Standard',
            q.period_end,date_trunc('second',q.expires_at),date_trunc('second',i.provider_create_claimed_at),1,0,'created')
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{winner}';
          select claim_paid_upgrade_predecessor_pause('{winner}','upgrade','owner');
          select record_paid_upgrade_predecessor_pause(q.id,'upgrade','owner','sub_Starter','plan_Starter','paused',
            q.period_start,q.period_end,null,q.source_payment_id)
          from billing_paid_upgrade_quotes q where q.id='{winner}';
          select record_paid_upgrade_mandate_authorization(q.id,'upgrade','owner','sub_Replacement','plan_Standard',
            q.period_end,q.period_end,date_trunc('second',q.expires_at),i.provider_created_at,'authenticated',0)
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{winner}';
        """)
        claim_payment = f"""select (claim_paid_upgrade_proration(q.id,'upgrade','owner',
          'paid-upgrade-payment-v1',q.total_paise,q.currency)->>'claimed')
          from billing_paid_upgrade_quotes q where q.id='{winner}';"""
        with ThreadPoolExecutor(max_workers=16) as pool:
            payment_claims = list(pool.map(lambda _: sql(claim_payment), range(16)))
        assert payment_claims.count("true") == 1 and payment_claims.count("false") == 15, payment_claims
        sql(f"""
          select bind_paid_upgrade_proration(q.id,'upgrade','owner','plink_Contention',
            'tu_' || replace(q.id::text,'-',''),q.total_paise,q.currency,
            i.proration_expires_at,date_trunc('second',i.proration_claimed_at))
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{winner}';
          select request_paid_upgrade_abort('{winner}','upgrade','owner');
        """)
        def settle_link(statement):
            try:
                return sql(statement)
            except subprocess.CalledProcessError as error:
                if not any(code in error.stderr for code in (
                    "paid_upgrade_proration_capture_conflict", "paid_upgrade_proration_closure_unverified"
                )):
                    raise
                return "blocked"

        def link_outcome(outcome):
            args = "'plink_Contention','cancelled',0,date_trunc('second',clock_timestamp())"
            rpc = "record_paid_upgrade_proration_closed"
            if outcome == "captured":
                rpc = "record_paid_upgrade_proration_capture"
                args = ("'plink_Contention','pay_Upgrade','order_Upgrade',q.total_paise,q.currency,"
                        "i.proration_provider_created_at,date_trunc('second',clock_timestamp())")
            return settle_link(f"""select ({rpc}(q.id,'upgrade','owner',{args})).proration_outcome
              from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{winner}';""")

        # Ensure the resume test below exercises the unpaid winner while both
        # outcome paths attempt to enter through their production row locks.
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(link_outcome, ["cancelled", "captured"]))
        assert outcomes.count("blocked") == 1, outcomes
        if "captured" in outcomes:
            try:
                sql(f"select record_paid_upgrade_candidate_closed('{winner}','upgrade','owner','sub_Replacement','cancelled',0);")
            except subprocess.CalledProcessError as error:
                assert "paid_upgrade_abort_requires_unpaid_checkout" in error.stderr
            else:
                raise AssertionError("capture allowed predecessor recovery")
            # Reset only disposable fixture data to cover the other branch.
            sql(f"""update billing_paid_upgrade_intents set proration_outcome=null,proration_outcome_at=null,
              proration_verified_at=null,proration_payment_id=null,proration_order_id=null,proration_payment_created_at=null
              where quote_id='{winner}';""")
            assert link_outcome("cancelled") == "cancelled"
        sql(f"""
          select record_paid_upgrade_candidate_closed('{winner}','upgrade','owner','sub_Replacement','cancelled',0);
        """)
        resume = f"select claim_paid_upgrade_predecessor_resume('{winner}','upgrade','owner');"
        with ThreadPoolExecutor(max_workers=16) as pool:
            claims = list(pool.map(lambda _: sql(resume), range(16)))
        assert claims.count("1") == 1 and claims.count("") == 15, claims
        sql(f"select defer_paid_upgrade_predecessor_resume('{winner}','upgrade','owner',1,60);")
        assert sql(resume) == ""
        sql(f"""update billing_paid_upgrade_intents
          set abort_resume_retry_at=abort_resume_claimed_at+interval '1 microsecond'
          where quote_id='{winner}';""")
        with ThreadPoolExecutor(max_workers=16) as pool:
            claims = list(pool.map(lambda _: sql(resume), range(16)))
        assert claims.count("2") == 1 and claims.count("") == 15, claims
        sql(f"select defer_paid_upgrade_predecessor_resume('{winner}','upgrade','owner',1,60);")
        assert sql(f"select abort_resume_retry_at is null from billing_paid_upgrade_intents where quote_id='{winner}';") == 't'

        for run_index in range(8):
            brand = f"replacement{run_index}"
            sub, [quote] = fixture(brand, 1)

            def create_replacement():
                try:
                    sql(f"insert into billing_mandate_replacements(id,subscription_id) values('{uuid4()}','{sub}');")
                    return "replacement"
                except subprocess.CalledProcessError as error:
                    if "paid_upgrade_already_in_progress" not in error.stderr:
                        raise
                    return "blocked"

            with ThreadPoolExecutor(max_workers=2) as pool:
                upgrade = pool.submit(confirm, quote, brand)
                replacement = pool.submit(create_replacement)
                result = [upgrade.result(), replacement.result()]
                assert result.count("blocked") == 1, result

        print("PASS PostgreSQL: checkout claims, capture versus closure, competing mandates and predecessor resumes")

        leases=[uuid4() for _ in range(16)]
        with ThreadPoolExecutor(max_workers=16) as pool:
            lease_results=list(pool.map(lambda lease: sql(
                f"select quote_id from claim_paid_upgrade_recovery('{lease}');"),leases))
        assert lease_results.count(winner) == 1 and lease_results.count("") == 15, lease_results
        original_lease=leases[lease_results.index(winner)]
        sql(f"update billing_paid_upgrade_intents set recovery_lease_until=now()-interval '1 second' where quote_id='{winner}';")
        renewed_lease=uuid4()
        assert sql(f"select quote_id from claim_paid_upgrade_recovery('{renewed_lease}');") == winner
        assert sql(f"select finish_paid_upgrade_recovery('{winner}','{original_lease}','review');") == "f"
        assert sql(f"select finish_paid_upgrade_recovery('{winner}','{renewed_lease}','waiting');") == "t"
        print("PASS PostgreSQL: one recovery lease for 16 contenders and stale lease rejection")

        switch_sub, [upgrade] = fixture("switch", 1)
        assert confirm(upgrade, "switch") == str(upgrade)
        sql(f"""
          update billing_subscriptions set provider_start_at=paid_until-interval '30 days' where id='{switch_sub}';
          insert into ai_trial_limits select brand_id,true,'paid',provider_start_at,paid_until,30,30000
            from billing_subscriptions where id='{switch_sub}';
          insert into ai_usage_cycles(brand_id,subscription_id,source_payment_id,cycle_kind,period_start,period_end,
              included_allowance,included_used,included_reserved)
            select brand_id,id,'pay_switch','paid',provider_start_at,paid_until,1000000,400000,100 from billing_subscriptions
            where id='{switch_sub}';
          select claim_paid_upgrade_mandate_creation('{upgrade}','switch','owner');
          select bind_paid_upgrade_mandate(q.id,'switch','owner','sub_SwitchTarget','plan_Standard',
            q.period_end,date_trunc('second',q.expires_at),date_trunc('second',i.provider_create_claimed_at),1,0,'created')
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{upgrade}';
          select claim_paid_upgrade_predecessor_pause('{upgrade}','switch','owner');
          select record_paid_upgrade_predecessor_pause(q.id,'switch','owner','sub_Starter','plan_Starter','paused',
            q.period_start,q.period_end,null,q.source_payment_id)
          from billing_paid_upgrade_quotes q where q.id='{upgrade}';
          select record_paid_upgrade_mandate_authorization(q.id,'switch','owner','sub_SwitchTarget','plan_Standard',
            q.period_end,q.period_end,date_trunc('second',q.expires_at),i.provider_created_at,'authenticated',0)
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{upgrade}';
          select claim_paid_upgrade_proration(q.id,'switch','owner','paid-upgrade-payment-v1',q.total_paise,q.currency)
          from billing_paid_upgrade_quotes q where q.id='{upgrade}';
          select bind_paid_upgrade_proration(q.id,'switch','owner','plink_Switch','tu_' || replace(q.id::text,'-',''),
            q.total_paise,q.currency,i.proration_expires_at,date_trunc('second',i.proration_claimed_at))
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{upgrade}';
          select record_paid_upgrade_proration_capture(q.id,'switch','owner',i.proration_link_id,'pay_SwitchCapture',
            'order_SwitchCapture',q.total_paise,q.currency,i.proration_provider_created_at,i.proration_provider_created_at)
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{upgrade}';
        """)
        with ThreadPoolExecutor(max_workers=16) as pool:
            retirements=list(pool.map(lambda _: sql(
                f"select claim_paid_upgrade_retirement('{upgrade}','switch','owner');"),range(16)))
        assert retirements.count("1") == 1 and retirements.count("") == 15, retirements
        apply=f"""select (apply_verified_paid_upgrade(q.id,'switch','owner','sub_Starter','plan_Starter',
          q.period_start,date_trunc('second',i.retirement_started_at),'sub_SwitchTarget',q.period_end,
          'pay_SwitchCapture','["widget","whatsapp"]',30,30000)).applied_at
          from billing_paid_upgrade_quotes q join billing_paid_upgrade_intents i on q.id=i.quote_id where q.id='{upgrade}';"""
        with ThreadPoolExecutor(max_workers=16) as pool:
            applications=list(pool.map(lambda _: sql(apply),range(16)))
        assert len(set(applications)) == 1 and applications[0], applications
        assert sql(f"""select c.included_allowance=1000000+q.included_token_increment
            and c.included_used=400000 and c.included_reserved=100 and c.period_end=q.period_end
            and s.paid_until=q.period_end and s.provider_subscription_id='sub_SwitchTarget'
            from billing_paid_upgrade_quotes q join ai_usage_cycles c on c.subscription_id=q.subscription_id
            join billing_subscriptions s on q.subscription_id=s.id where q.id='{upgrade}';""") == "t"
        print("PASS PostgreSQL: 16 competing retirement claims and 16 replays preserve one allowance increment")

        def refund(refund_id, amount, cumulative):
            try:
                return sql(f"""select record_verified_paid_upgrade_refund(q.id,'plink_Switch','order_SwitchCapture',
                  'pay_SwitchCapture',q.total_paise,q.currency,null,null,'{refund_id}',{amount},{cumulative})
                  from billing_paid_upgrade_quotes q where q.id='{upgrade}';""")
            except subprocess.CalledProcessError as error:
                if "paid_upgrade_refund_total_exceeds_evidence" not in error.stderr:
                    raise
                return "blocked"

        with ThreadPoolExecutor(max_workers=16) as pool:
            receipts=list(pool.map(lambda _: refund("rfnd_Repeat",100,100),range(16)))
        assert receipts.count("recorded") == 1 and receipts.count("already_recorded") == 15, receipts
        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts=list(pool.map(lambda key: refund(key,100,200),["rfnd_ParallelA","rfnd_ParallelB"]))
        assert receipts.count("recorded") == 1 and receipts.count("blocked") == 1, receipts
        assert sql(f"select sum(amount_paise) from billing_paid_upgrade_refunds where quote_id='{upgrade}';") == "200"
        assert sql(f"""select i.proration_financial_review_reason='refund' and i.applied_at is not null
            and s.paid_until=q.period_end from billing_paid_upgrade_intents i
            join billing_paid_upgrade_quotes q on q.id=i.quote_id join billing_subscriptions s on q.subscription_id=s.id
            where q.id='{upgrade}';""") == "t"
        print("PASS PostgreSQL: duplicate refund deliveries and competing distinct refunds preserve provider totals")
    finally:
        run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")
