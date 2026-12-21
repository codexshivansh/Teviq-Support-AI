-- Continues the signed regional USD charge fixture within its rollback.
do $regional_grace$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  mandate constant text := 'sub_RegionalSignedUSD';
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e81';
  paid_end timestamptz := clock_timestamp()-interval '47 hours 59 minutes';
  observed timestamptz := paid_end+interval '3 seconds';
  access jsonb;
  quote jsonb;
begin
  if has_function_privilege('authenticated',
    'public.record_verified_regional_renewal_observation(text,text,text,timestamptz,text,text,text,integer,timestamptz)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_renewal_observations','select,insert,update,delete')
  then raise exception 'Regional renewal evidence escaped service-only authority'; end if;

  -- Shift the signed cycle anchor in the rollback fixture only.
  update teviq_billing_private.regional_paid_cycles set
    period_start=paid_end-interval '30 days',period_end=paid_end,
    provider_paid_at=paid_end-interval '30 days' where payment_id='pay_SignedRegional';
  insert into teviq_billing_private.regional_prepaid_packages
    (package_version,country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor,
     total_minor,review_reference,effective_at,expires_at)
  values ('fixture-signed-usd-grace','BR','qa-regional-contract-v1','USD','credit-recharge-usd-v1',1253133,500,0,0,500,
    'fixture-signed-usd-grace',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour');
  quote := public.issue_reviewed_regional_prepaid_quote(brand,actor,quote_id,'fixture-signed-usd-grace')->'quote';
  if public.accept_reviewed_regional_prepaid_quote(brand,actor,quote_id,'regional-prepaid-v1',quote) is distinct from 'accepted'
  then raise exception 'The signed grace fixture could not accept terms'; end if;
  insert into teviq_billing_private.regional_prepaid_provider_order_claims values (quote_id,brand,'rzp_test_Fixture',clock_timestamp());
  if public.bind_reviewed_regional_prepaid_order(brand,actor,quote_id,'order_SignedRegionalGrace','USD','credit-recharge-usd-v1',500,
      floor(extract(epoch from clock_timestamp()))::bigint) is distinct from 'bound'
  then raise exception 'The signed grace fixture could not bind a reviewed order'; end if;

  if public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','INR',2099,paid_end) is distinct from 'renewal_evidence_mismatch'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','USD',2099,paid_end+interval '1 second') is distinct from 'renewal_evidence_mismatch'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_SignedRegional','USD',2099,paid_end) is distinct from 'renewal_evidence_mismatch'
  then raise exception 'Unverified, foreign-currency, wrong-boundary or already-paid evidence opened grace'; end if;
  if public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'recorded'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'already_recorded'
  then raise exception 'Exact renewal failure could not be recorded or replayed'; end if;
  access := public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture');
  if access->>'accessMode' is distinct from 'grace' or access->>'currency' is distinct from 'USD'
    or (access->>'checkoutBefore')::timestamptz is distinct from paid_end+interval '48 hours'
  then raise exception 'Grace did not preserve the exact prepaid-only cutoff and original currency'; end if;

  if public.record_verified_regional_renewal_observation(brand,mandate,'cancelled',observed,repeat('2',64),
      null,null,null,null) is distinct from 'recorded'
    or public.record_verified_regional_renewal_observation(brand,mandate,'halted',observed-interval '1 second',repeat('3',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'recorded'
    or public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'A stale observation or equal-timestamp cancellation reopened grace'; end if;

  -- Move the fixture past 48h and use a genuinely newer failure.
  update teviq_billing_private.regional_paid_cycles set period_end=paid_end-interval '2 minutes'
    where payment_id='pay_SignedRegional';
  if public.record_verified_regional_renewal_observation(brand,mandate,'halted',observed+interval '1 second',repeat('4',64),
      'inv_RegionalFailed','USD',2099,paid_end-interval '2 minutes') is distinct from 'recorded'
    or public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
    or (select count(*) from teviq_billing_private.regional_paid_cycles where provider_subscription_id=mandate)<>1
    or exists (select from public.ai_usage_cycles where brand_id=brand)
  then raise exception 'Grace extended the cutoff or created a funding cycle'; end if;
end;
$regional_grace$;
