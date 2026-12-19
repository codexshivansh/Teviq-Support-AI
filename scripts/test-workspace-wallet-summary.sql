begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('wallet-summary-a', 'Wallet summary A', 'fashion', 'English', true),
       ('wallet-summary-b', 'Wallet summary B', 'fashion', 'English', true);

insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('wallet-summary-owner', 'wallet-summary-a', 'wallet-summary-payer'),
       ('wallet-summary-other', 'wallet-summary-b', 'wallet-summary-other');

insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('wallet-summary-a', 'wallet-summary-admin', 'admin', 'active');

insert into public.billing_subscriptions (id, brand_id, owner_user_id, plan_version, provider_plan_id,
  amount_paise, currency, features, max_calls_per_day, max_tokens_per_day,
  trial_started_at, trial_ends_at, access_started_at, paid_until, consent_version)
values ('51f2bce1-1f28-454c-9d98-f83787dd8dd7', 'wallet-summary-a', 'wallet-summary-payer',
  'starter-test-v1', 'fixture', 99900, 'INR', '["widget"]', 30, 30000,
  date_trunc('second',now())-interval '43 days',date_trunc('second',now())-interval '40 days',
  date_trunc('second',now())-interval '43 days',now()+interval '1 day','fixture');

insert into public.ai_trial_limits (brand_id, enabled, access_mode, starts_at, ends_at)
values ('wallet-summary-a', true, 'paid', now()-interval '1 day', now()+interval '1 day');

insert into public.ai_usage_cycles (id, brand_id, subscription_id, cycle_kind, period_start, period_end,
  included_allowance, included_used, included_reserved)
values ('be94bf41-b3da-4bbf-9c61-05d4d083a040', 'wallet-summary-a', '51f2bce1-1f28-454c-9d98-f83787dd8dd7',
  'paid', now()-interval '1 day', now()+interval '1 day', 1000000, 200, 50);

insert into public.ai_wallet_reservations (id, brand_id, cycle_id, channel, model, max_tokens,
  included_reserved, credit_reserved_subpaise, rate_subpaise_per_million)
values ('5bd5e983-d201-4468-b6e6-49a569e742eb', 'wallet-summary-a', 'be94bf41-b3da-4bbf-9c61-05d4d083a040',
  'widget', 'fixture', 60, 50, 1000, 100000000);

insert into public.ai_credit_accounts(brand_id, available_subpaise, reserved_subpaise)
values ('wallet-summary-a',9007199254740993,1000),('wallet-summary-b',99999,0);

insert into public.ai_spending_policies(brand_id, daily_cap_subpaise, cycle_cap_subpaise, business_timezone)
values ('wallet-summary-a',2500,4200,'Asia/Kolkata');

insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference,created_at)
select gen_random_uuid(), 'wallet-summary-a', 'deposit', 1, 'older:' || n, now() - interval '1 day'
from generate_series(1,51) n;
insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference,created_at)
values (gen_random_uuid(),'wallet-summary-a','deposit',9007199254741942,'large-amount',now()),
       (gen_random_uuid(),'wallet-summary-b','deposit',99999,'other-workspace',now());

insert into public.ai_wallet_usage_alerts(brand_id,cycle_id,kind,threshold_percent)
values ('wallet-summary-a','be94bf41-b3da-4bbf-9c61-05d4d083a040','included_usage',50);

insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,status,created_at)
select gen_random_uuid(),'wallet-summary-a','wallet-summary-payer',10000,1800,11800,'review',now()-interval '1 hour'
from generate_series(1,21);
insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
  status,provider_payment_id,review_required,paid_at)
values (gen_random_uuid(),'wallet-summary-a','wallet-summary-payer',10000,1800,11800,
  'paid','pay_WalletSummaryFixture',true,now());

set local role service_role;
do $$
declare
  report jsonb := public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-owner',true);
begin
  if report->>'mode' is distinct from 'active'
    or report->'cycle'->>'includedRemaining' is distinct from '999750'
    or report->'balance' is distinct from '{"availableSubpaise":"9007199254740993","reservedSubpaise":"1000"}'::jsonb
    or report->'prepaidSpendHold' is distinct from 'true'::jsonb
    or report->'spendingCapacity'->>'dailyRemainingSubpaise' is distinct from '1500'
    or report->'spendingCapacity'->>'cycleRemainingSubpaise' is distinct from '3200'
    or (report->'spendingCapacity'->>'dailyResetAt')::timestamptz is distinct from
      (((now() at time zone 'Asia/Kolkata')::date+1)::timestamp at time zone 'Asia/Kolkata')
    or jsonb_array_length(report->'usageAlerts') is distinct from 1
    or jsonb_array_length(report->'transactions') is distinct from 50
    or jsonb_array_length(report->'recharges') is distinct from 20
    or report->'transactions'->0->>'amount_subpaise' is distinct from '9007199254741942'
    or report->'recharges'->0->>'total_paise' is distinct from '11800'
    or report->'recharges'->0 ? 'provider_payment_id'
  then raise exception 'Scoped paid wallet snapshot did not preserve exact accounting and bounds'; end if;

  if public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-payer',false) is distinct from report
    or public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-payer',true) is not null
    or public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-owner',false) is not null
    or public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-admin',true) is not null
    or public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-other',true) is not null
    or public.read_wallet_summary_snapshot('wallet-summary-b','wallet-summary-other',true) is not null
    or public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-owner',null) is not null
  then raise exception 'Wallet summary allowed an ineligible role or changed the legacy payer view'; end if;

  if has_function_privilege('anon','public.read_wallet_summary_snapshot(text,text,boolean)','execute')
    or has_function_privilege('authenticated','public.read_wallet_summary_snapshot(text,text,boolean)','execute')
    or not has_function_privilege('service_role','public.read_wallet_summary_snapshot(text,text,boolean)','execute')
  then raise exception 'Unexpected wallet summary privileges'; end if;
end;
$$;

reset role;
do $$
begin
  begin
    insert into public.ai_usage_cycles (id, brand_id, subscription_id, cycle_kind, period_start, period_end, included_allowance)
    values (gen_random_uuid(), 'wallet-summary-a', '51f2bce1-1f28-454c-9d98-f83787dd8dd7',
      'paid', now()-interval '2 days', now()+interval '2 days', 1000000);
    perform public.read_wallet_summary_snapshot('wallet-summary-a','wallet-summary-owner',true);
    raise exception 'Overlapping usage cycles returned an arbitrary allowance';
  exception when exclusion_violation or cardinality_violation then null;
  end;
end;
$$;

rollback;
