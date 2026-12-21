-- This fixture writes only regional ledgers, including a real USD row under
-- the installed schema. The legacy INR-only table and entitlement stay empty.
do $regional_usd$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  mandate constant text := 'sub_RegionalOriginalUSD';
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e61';
  first_start constant timestamptz := date_trunc('second',clock_timestamp())-interval '29 days';
  first_end constant timestamptz := first_start+interval '28 days';
  next_end constant timestamptz := first_end+interval '31 days';
  quote jsonb;
  claim jsonb;
  access jsonb;
begin
  if has_function_privilege('authenticated',
    'public.record_verified_regional_paid_cycle(text,text,text,text,text,integer,timestamptz,timestamptz,timestamptz,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_paid_cycles','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_paid_mandates','select,insert,update,delete')
  then raise exception 'Original-currency paid evidence is accessible outside the trusted RPC'; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '1 hour' where provider_plan_id='plan_QaRegionalGlobal';
  insert into teviq_billing_private.regional_paid_mandates
    (provider_subscription_id,brand_id,owner_id,provider_plan_id,commercial_version,currency,net_minor,tax_minor,
     total_minor,setup_at,authorized_at,first_debit_at,review_reference,review_required)
  values (mandate,brand,actor,'plan_QaRegionalGlobal','credit-subscription-usd-v1','USD',1999,100,2099,
    first_start-interval '78 hours',first_start-interval '72 hours',first_start,'fixture-global-mandate',false);

  if public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'INR',2099,first_start,first_end,first_start,'receipt-usd-1') is distinct from 'invoice_mismatch'
    or public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'USD',1999,first_start,first_end,first_start,'receipt-usd-1') is distinct from 'invoice_mismatch'
    or public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'USD',2099,first_start-interval '1 hour',first_end,first_start-interval '1 hour','receipt-usd-1') is distinct from 'cycle_boundary_mismatch'
  then raise exception 'Mismatched currency, tax inclusive amount or early first debit posted'; end if;

  if public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'USD',2099,first_start,first_end,first_start,'receipt-usd-1') is distinct from 'recorded'
  then raise exception 'Exact USD first debit was not retained'; end if;
  if public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'USD',2099,first_start,first_end,first_start,'receipt-usd-1') is distinct from 'already_recorded'
    or public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd1','inv_RegionalUsd1',
    'USD',2099,first_start,first_end,first_start,'receipt-substitution') is distinct from 'invoice_conflict'
  then raise exception 'Original currency receipt replay was not exact'; end if;

  if public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd2','inv_RegionalUsd2',
    'USD',2099,first_end+interval '1 hour',next_end,first_end+interval '1 hour','receipt-usd-2') is distinct from 'cycle_boundary_mismatch'
    or public.record_verified_regional_paid_cycle(brand,mandate,'pay_RegionalUsd2','inv_RegionalUsd2',
    'USD',2099,first_end,next_end,first_end,'receipt-usd-2') is distinct from 'recorded'
  then raise exception 'Renewal continuity failed'; end if;

  -- Set up one additional approved package and order without a real provider call.
  insert into teviq_billing_private.regional_prepaid_packages
    (package_version,country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor,
      total_minor,review_reference,effective_at,expires_at)
  values ('fixture-usd-paid-cycle','BR','qa-regional-contract-v1','USD','credit-recharge-usd-v1',1253133,500,0,0,500,
    'fixture-usd-paid-cycle',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour');
  quote := public.issue_reviewed_regional_prepaid_quote(brand,actor,quote_id,'fixture-usd-paid-cycle')->'quote';
  if public.accept_reviewed_regional_prepaid_quote(brand,actor,quote_id,'regional-prepaid-v1',quote) is distinct from 'accepted'
  then raise exception 'USD checkout fixture consent failed'; end if;

  -- The previous fixture deliberately leaves an unresolved dispatch. This
  -- rollback-only fixture provisions an already reviewed order claim.
  insert into teviq_billing_private.regional_prepaid_provider_order_claims values (quote_id,brand,'rzp_test_Fixture',clock_timestamp());
  if public.bind_reviewed_regional_prepaid_order(brand,actor,quote_id,'order_RegionalUSDCheckout',
      'USD','credit-recharge-usd-v1',500,floor(extract(epoch from clock_timestamp()))::bigint) is distinct from 'bound'
  then raise exception 'USD checkout fixture binding failed'; end if;

  access := public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture');
  if access->>'accessMode' is distinct from 'paid' or access->>'currency' is distinct from 'USD'
    or access->>'totalMinor' is distinct from '500'
  then raise exception 'USD eligibility did not use original-currency regional evidence'; end if;
  update teviq_billing_private.regional_paid_mandates set review_required=true where provider_subscription_id=mandate;
  if public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
    or exists (select from public.billing_subscriptions where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
    or (select count(*) from teviq_billing_private.regional_paid_cycles where currency='USD'
      and provider_subscription_id=mandate and total_minor=2099 and included_tokens=1000000) <> 2
  then raise exception 'Review state, inclusion or legacy isolation failed'; end if;
end;
$regional_usd$;
