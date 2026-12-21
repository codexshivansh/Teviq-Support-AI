insert into public.brands(id, brand_name, brand_category, support_language)
select 'qa-regional-contract-' || fixture, 'Regional contract QA', 'Software', 'English'
from unnest(array['india', 'global', 'second', 'history', 'access', 'unreviewed']) fixture;
insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id)
select 'user_RegionalContract' || fixture, 'qa-regional-contract-' || fixture, 'user_RegionalContract' || fixture
from unnest(array['india', 'global', 'second', 'history', 'access', 'unreviewed']) fixture;
insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at)
values ('user_RegionalContractVerifier', 'platform_owner', 'active', 'fixture', 'regional-contract', now());
insert into public.billing_verified_businesses(id) values ('d428e5ac-7073-4fc8-adb3-f9428bc624a1');
insert into public.billing_verified_business_workspaces(brand_id, business_id)
select 'qa-regional-contract-' || fixture, 'd428e5ac-7073-4fc8-adb3-f9428bc624a1'::uuid
from unnest(array['india', 'global', 'second', 'history', 'access', 'unreviewed']) fixture;
insert into teviq_billing_private.billing_country_policies
  (country_code, policy_version, currency, approval_reference, effective_at)
values ('BR','qa-regional-contract-v1','USD','qa-regional-contract-approval',now());

do $bindings$
declare fixture text;
begin
  foreach fixture in array array['india', 'global', 'second', 'history', 'access'] loop
    if teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-regional-contract-' || fixture, 'd428e5ac-7073-4fc8-adb3-f9428bc624a1', 'user_RegionalContract' || fixture,
      'user_RegionalContractVerifier', case when fixture = 'global' then 'BR' else 'IN' end,
      case when fixture = 'global' then 'qa-regional-contract-v1' else 'india-billing-country-v1' end,
      'qa-regional-contract-' || fixture
    ) <> 'bound' then raise exception 'Fixture did not bind: %', fixture; end if;
  end loop;
  if has_function_privilege('anon','public.reserve_reviewed_regional_credit_contract(text,text,uuid,jsonb)','execute')
    or has_function_privilege('authenticated','public.reserve_reviewed_regional_credit_contract(text,text,uuid,jsonb)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_credit_contract_reservations','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_credit_test_plan_attestations','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_credit_contract_terms','select,insert,update,delete')
  then raise exception 'Regional terms or provider attestations leaked to app roles'; end if;
end;
$bindings$;

create function pg_temp.regional_contract_fixture(p_market text)
returns jsonb language sql immutable set search_path = '' as $$
  select case when p_market = 'india' then
    '{"market":"india","policyVersion":"india-billing-country-v1","commercialVersion":"credit-subscription-inr-v2",
      "currency":"INR","amountMinor":99900,"monthlyCredits":1000,"channels":["widget","whatsapp","instagram"],
      "interval":"month","intervalCount":1,"providerPlanId":"plan_QaRegionalIndia"}'
  else
    '{"market":"international","policyVersion":"qa-regional-contract-v1","commercialVersion":"credit-subscription-usd-v1",
      "currency":"USD","amountMinor":1999,"monthlyCredits":1000,"channels":["widget","whatsapp","instagram"],
      "interval":"month","intervalCount":1,"providerPlanId":"plan_QaRegionalGlobal"}'
  end::jsonb;
$$;

do $unattested$
begin
  if public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',
    'a49c516f-f5ad-4126-8649-63f883716a01',pg_temp.regional_contract_fixture('india')) <> 'test_plan_unattested'
  then raise exception 'An unverified provider ID was accepted'; end if;
end;
$unattested$;

insert into teviq_billing_private.regional_credit_test_plan_attestations
  (provider_plan_id, commercial_version, verified_at, evidence_reference) values
  ('plan_QaRegionalIndia','credit-subscription-inr-v2',clock_timestamp(),'qa-regional-contract-inr'),
  ('plan_QaRegionalGlobal','credit-subscription-usd-v1',clock_timestamp(),'qa-regional-contract-usd');

do $missing_deadline$
begin
  if public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',
    'a49c516f-f5ad-4126-8649-63f883716a01',pg_temp.regional_contract_fixture('india')) <> 'test_plan_unattested'
  then raise exception 'Evidence without a reviewed deadline was accepted'; end if;
end;
$missing_deadline$;

update teviq_billing_private.regional_credit_test_plan_attestations
set expires_at = clock_timestamp() + interval '1 hour'
where provider_plan_id in ('plan_QaRegionalIndia', 'plan_QaRegionalGlobal');

insert into public.billing_orders(id,brand_id,owner_user_id,provider_order_id,plan_version,amount_paise,
  currency,duration_days,max_calls_per_day,max_tokens_per_day,features,status)
values ('663b882d-9eca-4b0f-9413-d3333a61e6e0','qa-regional-contract-history','user_RegionalContracthistory',
  'order_QaRegionalContractHistory','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled');
insert into public.ai_trial_limits(brand_id, enabled, access_mode, no_cap, starts_at, ends_at)
values ('qa-regional-contract-access', true, 'paid', false, now() - interval '1 day', now() + interval '1 day');

set role service_role;
do $claim$
declare
  original constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a01';
  alternate constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  india constant jsonb := pg_temp.regional_contract_fixture('india');
  international constant jsonb := pg_temp.regional_contract_fixture('international');
  bad jsonb;
begin
  foreach bad in array array[
    international, india || '{"policyVersion":"other-review"}', india || '{"amountMinor":99800}',
    india || '{"amountMinor":"99900"}', india || '{"currency":"USD"}', india || '{"monthlyCredits":1001}',
    india || '{"channels":["whatsapp","instagram"]}', india || '{"interval":"year"}', india || '{"intervalCount":12}',
    india || '{"providerPaymentId":"internal"}'
  ] loop
    if public.reserve_reviewed_regional_credit_contract(
      'qa-regional-contract-india','user_RegionalContractindia',original,bad) <> 'contract_terms_mismatch'
    then raise exception 'An altered contract snapshot was accepted'; end if;
  end loop;
  if public.reserve_reviewed_regional_credit_contract(
      'qa-regional-contract-india','user_RegionalContractindia',original,india || '{"providerPlanId":"plan_QaRegionalGlobal"}')
      <> 'test_plan_unattested'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractsecond',original,india)
      <> 'reviewed_market_unavailable'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-unreviewed','user_RegionalContractunreviewed',original,india)
      <> 'reviewed_market_unavailable'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-history','user_RegionalContracthistory',original,india)
      <> 'billing_history_requires_review'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-access','user_RegionalContractaccess',original,india)
      <> 'billing_history_requires_review'
  then raise exception 'Unauthorized or overlapping contract claim passed validation'; end if;

  if public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',original,india)
      <> 'reserved'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',original,india)
      <> 'already_reserved'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',alternate,india)
      <> 'workspace_contract_conflict'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-second','user_RegionalContractsecond',original,india)
      <> 'request_conflict'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-global','user_RegionalContractglobal',alternate,international)
      <> 'reserved'
  then raise exception 'Idempotent, cross-workspace or original currency claim returned the wrong outcome'; end if;
end;
$claim$;
reset role;

update teviq_billing_private.regional_credit_test_plan_attestations
set expires_at = clock_timestamp()
where provider_plan_id = 'plan_QaRegionalIndia';

do $expired$
begin
  if public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',
    'a49c516f-f5ad-4126-8649-63f883716a01',pg_temp.regional_contract_fixture('india')) <> 'test_plan_unattested'
  then raise exception 'An exact replay bypassed expired evidence'; end if;
end;
$expired$;

update public.client_workspace_owners set owner_user_id = 'user_RegionalContractNewOwner'
where brand_id = 'qa-regional-contract-india';
update teviq_billing_private.regional_credit_test_plan_attestations set withdrawn_at = clock_timestamp()
where provider_plan_id = 'plan_QaRegionalGlobal';

do $retained$
begin
  if public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractindia',
      'a49c516f-f5ad-4126-8649-63f883716a01',pg_temp.regional_contract_fixture('india')) <> 'reviewed_market_unavailable'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-india','user_RegionalContractNewOwner',
      'a49c516f-f5ad-4126-8649-63f883716a01',pg_temp.regional_contract_fixture('india')) <> 'reviewed_market_unavailable'
    or public.reserve_reviewed_regional_credit_contract('qa-regional-contract-global','user_RegionalContractglobal',
      'a49c516f-f5ad-4126-8649-63f883716a02',pg_temp.regional_contract_fixture('international')) <> 'test_plan_unattested'
    or (select count(*) from teviq_billing_private.regional_credit_contract_reservations
      where brand_id like 'qa-regional-contract-%') <> 2
    or not exists (select from teviq_billing_private.regional_credit_contract_reservations
      where brand_id = 'qa-regional-contract-india' and workspace_owner_id = 'user_RegionalContractindia'
        and country_code = 'IN' and currency = 'INR' and terms = pg_temp.regional_contract_fixture('india'))
    or not exists (select from teviq_billing_private.regional_credit_contract_reservations
      where brand_id = 'qa-regional-contract-global' and country_code = 'BR' and currency = 'USD'
        and terms = pg_temp.regional_contract_fixture('international'))
    or exists (select from public.billing_subscriptions where brand_id like 'qa-regional-contract-%')
    or exists (select from public.ai_usage_cycles where brand_id like 'qa-regional-contract-%')
  then raise exception 'Replay bypassed current authority or modified live billing'; end if;
end;
$retained$;
