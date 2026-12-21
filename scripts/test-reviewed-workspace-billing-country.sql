insert into public.brands(id, brand_name, brand_category, support_language, is_active)
select id, 'Billing country QA', 'Software', 'English', id <> 'qa-billing-country-closed'
from unnest(array[
  'qa-billing-country-india', 'qa-billing-country-us', 'qa-billing-country-unlinked',
  'qa-billing-country-history', 'qa-billing-country-wallet', 'qa-billing-country-closed'
]) id;

insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id) values
  ('user_CountryIndia','qa-billing-country-india','user_CountryIndia'),
  ('user_CountryUs','qa-billing-country-us','user_CountryUs'),
  ('user_CountryUnlinked','qa-billing-country-unlinked','user_CountryUnlinked'),
  ('user_CountryHistory','qa-billing-country-history','user_CountryHistory'),
  ('user_CountryWallet','qa-billing-country-wallet','user_CountryWallet'),
  ('user_CountryClosed','qa-billing-country-closed','user_CountryClosed');

insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at) values
  ('user_CountryVerifier','platform_owner','active','fixture','qa-country-verifier', now()),
  ('user_CountrySuspended','platform_owner','suspended','fixture','qa-country-suspended', now()),
  ('user_CountryCofounder','cofounder_admin','active','fixture','qa-country-cofounder', now()),
  ('user_CountryFuture','platform_owner','active','fixture','qa-country-future', now() + interval '1 day');

insert into public.billing_verified_businesses(id, trial_subscription_id, trial_consumed_at) values
  ('ff1fc13b-9ce0-4358-b587-2376cc57300a','3b23fbc6-2bae-4bb0-9dae-fd6b8eb92cca',now()),
  ('ff1fc13b-9ce0-4358-b587-2376cc57300b',null,null);

insert into public.billing_verified_business_workspaces(brand_id, business_id)
select id, 'ff1fc13b-9ce0-4358-b587-2376cc57300a'::uuid
from public.brands
where id in ('qa-billing-country-india', 'qa-billing-country-history', 'qa-billing-country-wallet', 'qa-billing-country-closed')
union all select 'qa-billing-country-us', 'ff1fc13b-9ce0-4358-b587-2376cc57300b'::uuid;

insert into public.billing_orders(id, brand_id, owner_user_id, provider_order_id, plan_version, amount_paise,
  currency, duration_days, max_calls_per_day, max_tokens_per_day, features, status)
values ('5d7b4d94-d4da-40ed-ada1-502157568c74','qa-billing-country-history','user_CountryHistory',
  'order_QaCountryHistory','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled');

insert into public.ai_credit_accounts(brand_id, available_subpaise) values ('qa-billing-country-wallet', 10000);

do $fixture$
declare
  india constant text := 'qa-billing-country-india';
  america constant text := 'qa-billing-country-us';
  india_business constant uuid := 'ff1fc13b-9ce0-4358-b587-2376cc57300a';
  us_business constant uuid := 'ff1fc13b-9ce0-4358-b587-2376cc57300b';
  operator constant text := 'user_CountryVerifier';
  role_name text;
  original_bound_at timestamptz;
begin
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if has_function_privilege(role_name,
      'teviq_billing_private.bind_reviewed_workspace_billing_country(text,uuid,text,text,text,text,text)', 'execute')
      or has_table_privilege(role_name, 'teviq_billing_private.billing_country_policies', 'select,insert,update,delete')
      or has_table_privilege(role_name, 'teviq_billing_private.workspace_billing_country_bindings', 'select,insert,update,delete')
    then raise exception 'Unapproved role can access billing country review'; end if;
  end loop;

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', operator, 'in', 'india-billing-country-v1', 'qa-country-india')
      <> 'invalid_input'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', 'user_CountrySuspended', 'IN', 'india-billing-country-v1',
      'qa-country-india') <> 'operator_unavailable'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', 'user_CountryCofounder', 'IN', 'india-billing-country-v1',
      'qa-country-india') <> 'operator_unavailable'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', 'user_CountryFuture', 'IN', 'india-billing-country-v1',
      'qa-country-india') <> 'operator_unavailable'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryUs', operator, 'IN', 'india-billing-country-v1', 'qa-country-india')
      <> 'workspace_unavailable'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, us_business, 'user_CountryIndia', operator, 'IN', 'india-billing-country-v1', 'qa-country-india')
      <> 'verified_business_required'
  then raise exception 'Unverified billing country evidence passed validation'; end if;

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-billing-country-unlinked', india_business, 'user_CountryUnlinked', operator, 'IN', 'india-billing-country-v1',
      'qa-country-unlinked') <> 'verified_business_required'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-billing-country-closed', india_business, 'user_CountryClosed', operator, 'IN', 'india-billing-country-v1',
      'qa-country-closed') <> 'workspace_unavailable'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-billing-country-history', india_business, 'user_CountryHistory', operator, 'IN', 'india-billing-country-v1',
      'qa-country-history') <> 'billing_history_requires_review'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-billing-country-wallet', india_business, 'user_CountryWallet', operator, 'IN', 'india-billing-country-v1',
      'qa-country-wallet') <> 'billing_history_requires_review'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      america, us_business, 'user_CountryUs', operator, 'US', 'qa-us-v1', 'qa-country-us') <> 'country_not_eligible'
  then raise exception 'Ineligible workspace or nonconfigured market was bound'; end if;

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', operator, 'IN', 'india-billing-country-v1', 'qa-country-india')
      <> 'bound' then raise exception 'Reviewed India binding did not succeed'; end if;
  select bound_at into strict original_bound_at
    from teviq_billing_private.workspace_billing_country_bindings where brand_id = india and currency = 'INR';
  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', operator, 'IN', 'india-billing-country-v1', 'qa-country-india')
      <> 'already_bound'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', operator, 'IN', 'india-billing-country-v1', 'qa-country-replacement')
      <> 'country_migration_requires_review'
    or not exists (select from teviq_billing_private.workspace_billing_country_bindings
      where brand_id = india and bound_at = original_bound_at and review_reference = 'qa-country-india')
  then raise exception 'The verified binding omitted replay protection'; end if;

  insert into teviq_billing_private.billing_country_policies
    (country_code, policy_version, currency, approval_reference, effective_at, retired_at) values
    ('US', 'qa-us-v0', 'USD', 'qa-authority-retired', now() - interval '2 days', now() - interval '1 day'),
    ('US', 'qa-us-v1', 'USD', 'qa-authority-current', now(), null),
    ('CA', 'qa-ca-future', 'USD', 'qa-authority-future', now() + interval '1 day', null);

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      america, us_business, 'user_CountryUs', operator, 'US', 'qa-us-v0', 'qa-country-us') <> 'country_not_eligible'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      america, us_business, 'user_CountryUs', operator, 'CA', 'qa-ca-future', 'qa-country-us') <> 'country_not_eligible'
    or teviq_billing_private.bind_reviewed_workspace_billing_country(
      america, us_business, 'user_CountryUs', operator, 'US', 'qa-us-v1', 'qa-country-india') <> 'review_conflict'
    or exists (select from teviq_billing_private.workspace_billing_country_bindings where brand_id = america)
  then raise exception 'Expired, premature or replayed eligibility evidence was accepted'; end if;

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      america, us_business, 'user_CountryUs', operator, 'US', 'qa-us-v1', 'qa-country-us') <> 'bound'
  then raise exception 'Reviewed US binding did not succeed'; end if;

  if teviq_billing_private.bind_reviewed_workspace_billing_country(
      india, india_business, 'user_CountryIndia', operator, 'US', 'qa-us-v1', 'qa-country-move')
      <> 'country_migration_requires_review'
    or not exists (select from teviq_billing_private.workspace_billing_country_bindings
      where brand_id = america and country_code = 'US' and currency = 'USD' and policy_version = 'qa-us-v1'
        and operator_user_id = operator and review_reference = 'qa-country-us')
    or not exists (select from public.billing_verified_businesses
      where id = india_business and trial_subscription_id = '3b23fbc6-2bae-4bb0-9dae-fd6b8eb92cca'
        and trial_consumed_at is not null)
    or not exists (select from public.billing_orders
      where brand_id = 'qa-billing-country-history' and currency = 'INR' and amount_paise = 99900 and status = 'cancelled')
    or exists (select from public.billing_subscriptions where brand_id in (india, america))
  then raise exception 'Country binding bypassed policy or changed billing history'; end if;
end;
$fixture$;
