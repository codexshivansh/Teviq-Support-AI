insert into public.brands(id, brand_name, brand_category, support_language)
select 'qa-country-correction-' || tag, 'Billing country correction QA', 'Software', 'English'
from unnest(array['A','B','C','D']) tag;
insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id)
select 'user_CountryCorrection' || tag, 'qa-country-correction-' || tag, 'user_CountryCorrection' || tag
from unnest(array['A','B','C','D']) tag;

insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at) values
  ('user_CountryCorrectionOperator','platform_owner','active','fixture','qa-correction-operator',now()),
  ('user_CountryCorrectionSuspended','platform_owner','suspended','fixture','qa-correction-suspended',now()),
  ('user_CountryCorrectionCofounder','cofounder_admin','active','fixture','qa-correction-cofounder',now());

insert into public.billing_verified_businesses(id)
values ('254ddfd1-2480-49c8-9853-b8eb737b8c91'),('254ddfd1-2480-49c8-9853-b8eb737b8c92');
insert into public.billing_verified_business_workspaces(brand_id, business_id)
select 'qa-country-correction-' || tag,
  case when tag = 'D' then '254ddfd1-2480-49c8-9853-b8eb737b8c92'::uuid
  else '254ddfd1-2480-49c8-9853-b8eb737b8c91'::uuid end
from unnest(array['A','B','C','D']) tag;

insert into teviq_billing_private.billing_country_policies
  (country_code, policy_version, currency, approval_reference, effective_at, retired_at) values
  ('US','qa-correction-eligible','USD','qa-correction-approved',now() - interval '1 day',null),
  ('CA','qa-correction-future','USD','qa-correction-future',now() + interval '1 day',null),
  ('GB','qa-correction-retired','USD','qa-correction-retired',now() - interval '2 days',now() - interval '1 day');

do $seed$
declare tag text;
begin
  foreach tag in array array['A','B','C'] loop
    if teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-country-correction-' || tag,'254ddfd1-2480-49c8-9853-b8eb737b8c91',
      'user_CountryCorrection' || tag,'user_CountryCorrectionOperator','IN','india-billing-country-v1',
      'qa-correction-original-' || tag) <> 'bound'
    then raise exception 'Could not seed reviewed billing country'; end if;
  end loop;
end;
$seed$;

insert into public.billing_orders(id, brand_id, owner_user_id, provider_order_id, plan_version, amount_paise,
  currency, duration_days, max_calls_per_day, max_tokens_per_day, features, status)
values ('254ddfd1-2480-49c8-9853-b8eb737b8c93','qa-country-correction-B','user_CountryCorrectionB',
  'order_QaCountryCorrectionHistory','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled');

insert into teviq_billing_private.regional_credit_test_plan_attestations
  (provider_plan_id, commercial_version, verified_at, expires_at, withdrawn_at, evidence_reference)
values ('plan_QaCountryCorrection','credit-subscription-inr-v2',clock_timestamp()-interval '2 days',
  clock_timestamp()-interval '1 day',clock_timestamp()-interval '1 day','qa-country-correction-plan');
insert into teviq_billing_private.regional_credit_contract_reservations
  (brand_id, request_id, workspace_owner_id, business_id, country_code, policy_version, currency,
    commercial_version, provider_plan_id, terms)
values ('qa-country-correction-C','254ddfd1-2480-49c8-9853-b8eb737b8c94','user_CountryCorrectionC',
  '254ddfd1-2480-49c8-9853-b8eb737b8c91','IN','india-billing-country-v1','INR','credit-subscription-inr-v2',
  'plan_QaCountryCorrection','{}');

do $fixture$
declare
  a constant text := 'qa-country-correction-A';
  b constant text := 'qa-country-correction-B';
  c constant text := 'qa-country-correction-C';
  business constant uuid := '254ddfd1-2480-49c8-9853-b8eb737b8c91';
  other_business constant uuid := '254ddfd1-2480-49c8-9853-b8eb737b8c92';
  operator constant text := 'user_CountryCorrectionOperator';
  original constant text := 'qa-correction-original-A';
  request constant text := 'qa-correction-reviewed-A';
  role_name text;
  previous jsonb;
begin
  foreach role_name in array array['anon','authenticated','service_role'] loop
    if has_function_privilege(role_name,
      'teviq_billing_private.correct_reviewed_workspace_billing_country(text,uuid,text,text,text,text,text,text,text,text)',
      'execute')
      or has_table_privilege(role_name,'teviq_billing_private.billing_country_corrections','select,insert,update,delete')
      or has_table_privilege(role_name,'teviq_billing_private.billing_country_review_references','select,insert,update,delete')
    then raise exception 'Unexpected correction privilege for %',role_name; end if;
  end loop;

  if teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA','user_CountryCorrectionCofounder',
      original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'operator_unavailable'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA','user_CountryCorrectionSuspended',
      original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'operator_unavailable'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionD',operator,
      original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'workspace_unavailable'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,other_business,'user_CountryCorrectionA',operator,
      original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'binding_unavailable'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA',operator,
      'wrong-prior-review','IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'binding_changed'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA',operator,
      original,'IN','india-billing-country-v1','CA','qa-correction-future',request) <> 'country_not_eligible'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA',operator,
      original,'IN','india-billing-country-v1','GB','qa-correction-retired',request) <> 'country_not_eligible'
  then raise exception 'Correction accepted stale or unapproved evidence'; end if;

  if teviq_billing_private.correct_reviewed_workspace_billing_country(
      b,business,'user_CountryCorrectionB',operator,
      'qa-correction-original-B','IN','india-billing-country-v1','US','qa-correction-eligible',request)
      <> 'billing_history_requires_review'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      c,business,'user_CountryCorrectionC',operator,
      'qa-correction-original-C','IN','india-billing-country-v1','US','qa-correction-eligible',request)
      <> 'billing_history_requires_review'
  then raise exception 'Correction overrode regional or legacy financial history'; end if;

  perform set_config('TimeZone','UTC',true);
  select to_jsonb(binding) into strict previous
    from teviq_billing_private.workspace_billing_country_bindings binding where brand_id = a;

  if teviq_billing_private.correct_reviewed_workspace_billing_country(
    a,business,'user_CountryCorrectionA',operator,
    original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'corrected'
  then raise exception 'Exact approved country correction did not advance binding'; end if;
  if not exists (
      select from teviq_billing_private.billing_country_corrections audit
      join teviq_billing_private.workspace_billing_country_bindings binding using (brand_id)
      where audit.review_reference = request and audit.prior_binding = previous
        and audit.corrected_binding = to_jsonb(binding) and audit.policy_approval_reference = 'qa-correction-approved'
        and binding.country_code = 'US' and binding.currency = 'USD'
        and binding.business_id = business and binding.bound_at = audit.corrected_at
    ) or (select count(*) from teviq_billing_private.billing_country_corrections) <> 1
  then raise exception 'Correction did not retain the exact prior and corrected bindings'; end if;

  perform set_config('TimeZone','Asia/Kolkata',true);
  if teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA',operator,
      original,'IN','india-billing-country-v1','US','qa-correction-eligible',request) <> 'already_corrected'
    or teviq_billing_private.correct_reviewed_workspace_billing_country(
      a,business,'user_CountryCorrectionA',operator,
      original,'IN','india-billing-country-v1','US','qa-correction-other',request) <> 'review_conflict'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-country-correction-D',other_business,'user_CountryCorrectionD',operator,
      'IN','india-billing-country-v1',original) <> 'review_conflict'
  then raise exception 'Correction replay or retired review reference reuse was not fenced'; end if;
end;
$fixture$;

-- Run in a fresh statement so the stable market resolver sees the corrected binding time.
do $resolved$
begin
  if public.resolve_reviewed_workspace_billing_market('qa-country-correction-A','user_CountryCorrectionA')
    is distinct from '{"market":"international","currency":"USD","policyVersion":"qa-correction-eligible"}'::jsonb
  then raise exception 'The owner did not resolve the corrected approved market'; end if;
end;
$resolved$;
