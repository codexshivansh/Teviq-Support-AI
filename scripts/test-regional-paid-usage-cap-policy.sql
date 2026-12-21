-- Run with the reviewed regional contract fixtures in a rollback savepoint.
do $regional_paid_usage_cap$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  save_id constant uuid := 'e7b66b4c-e8d5-4980-b4e7-7768a6cb8db1';
  disable_id constant uuid := 'e7b66b4c-e8d5-4980-b4e7-7768a6cb8db2';
  exact_cap constant bigint := 9007199254740993;
  price constant text := 'credit-recharge-usd-v1';
  policy jsonb;
begin
  if has_function_privilege('authenticated',
      'teviq_billing_private.record_regional_paid_usage_cap_policy(text,text,uuid,uuid,text,text,bigint,bigint,text)','execute')
    or has_function_privilege('service_role',
      'teviq_billing_private.lock_regional_paid_usage_cap_policy(text,uuid,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_paid_usage_cap_policies','select,insert,update,delete')
  then raise exception 'Regional cap policy escaped the private transaction boundary'; end if;

  if teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'USD',price)->>'status' is distinct from 'unconfigured'
    or teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'INR','credit-recharge-inr-v2') is not null
    or teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'USD','credit-recharge-inr-v2') is not null
    or teviq_billing_private.lock_regional_paid_usage_cap_policy('foreign',contract,'USD',price) is not null
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,'user_NoAuthority',save_id,contract,'USD',price,
      exact_cap,0,'America/Sao_Paulo') is distinct from 'policy_unavailable'
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      -1,0,'America/Sao_Paulo') is distinct from 'invalid_policy'
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      exact_cap,0,'No/Timezone') is distinct from 'invalid_policy'
  then raise exception 'Invalid owner, scope, amount or timezone reached the policy'; end if;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      exact_cap,0,'America/Sao_Paulo') is distinct from 'recorded'
  then raise exception 'Current owner could not review an exact cap'; end if;
  policy := teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'USD',price);
  if policy->>'status' is distinct from 'configured' or policy->>'dailyCapSubminor' is distinct from exact_cap::text
    or policy->>'cycleCapSubminor' is distinct from '0' or policy->>'currency' is distinct from 'USD'
    or policy->>'businessTimezone' is distinct from 'America/Sao_Paulo'
    or policy->>'requestId' is distinct from save_id::text or policy->>'contractRequestId' is distinct from contract::text
    or policy->>'usagePriceVersion' is distinct from price
    or policy->>'commercialVersion' is distinct from 'credit-subscription-usd-v1'
    or jsonb_typeof(policy->'dailyCapSubminor') is distinct from 'string'
  then raise exception 'Policy lost original currency, configured zero or exact precision'; end if;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      exact_cap,1,'America/Sao_Paulo') is distinct from 'policy_conflict'
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,disable_id,contract,'USD',price,
      null,null,'America/Sao_Paulo') is distinct from 'recorded'
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      exact_cap,0,'America/Sao_Paulo') is distinct from 'already_recorded'
  then raise exception 'Replay could not preserve the original owner decision'; end if;
  policy := teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'USD',price);
  if policy->>'status' is distinct from 'disabled' or policy->>'requestId' is distinct from disable_id::text
    or policy->>'dailyCapSubminor' is not null or policy->>'cycleCapSubminor' is not null
    or (select count(*) from teviq_billing_private.regional_paid_usage_cap_policies where brand_id=brand)<>2
  then raise exception 'Replaying a historical enabled cap replaced a later opt-out'; end if;

  -- An independent INR reservation still uses only its own original currency.
  update public.client_workspace_owners set owner_user_id='user_RegionalContractindia' where brand_id='qa-regional-contract-india';
  if teviq_billing_private.lock_regional_paid_usage_cap_policy('qa-regional-contract-india',
      'a49c516f-f5ad-4126-8649-63f883716a01','INR','credit-recharge-inr-v2')->>'status' is distinct from 'unconfigured'
  then raise exception 'An independent INR contract inherited a regional USD decision'; end if;
  if exists (select from public.ai_spending_policies where brand_id=brand)
    or exists (select from public.ai_spending_policy_audit where brand_id=brand)
    or exists (select from public.ai_wallet_reservations where brand_id=brand)
  then raise exception 'Recording the new policy changed legacy caps or created a usage reservation'; end if;

  update public.client_workspace_owners set owner_user_id='user_RegionalFormerOwnerReplacement' where brand_id=brand;
  if teviq_billing_private.lock_regional_paid_usage_cap_policy(brand,contract,'USD',price) is not null
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,save_id,contract,'USD',price,
      exact_cap,0,'America/Sao_Paulo') is distinct from 'policy_unavailable'
  then raise exception 'Stale workspace ownership retained policy authority'; end if;
end;
$regional_paid_usage_cap$;
