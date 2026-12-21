-- Continues the signed regional USD charge fixture within its rollback.
do $regional_grace$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  mandate constant text := 'sub_RegionalSignedUSD';
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e81';
  plan constant text := 'plan_QaRegionalGlobal';
  first_debit timestamptz;
  paid_end timestamptz := date_trunc('second',clock_timestamp())-interval '47 hours 59 minutes';
  observed timestamptz := paid_end+interval '3 seconds';
  access jsonb;
  quote jsonb;
begin
  if has_function_privilege('authenticated',
    'public.record_verified_regional_renewal_observation(text,text,text,timestamptz,text,text,text,integer,timestamptz)','execute')
    or has_function_privilege('authenticated',
      'public.record_regional_renewal_receipt(text,text,text,timestamptz,text,text,timestamptz,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_renewal_receipts','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_renewal_observations','select,insert,update,delete')
  then raise exception 'Regional renewal evidence escaped service-only authority'; end if;

  select first_debit_at into first_debit from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=mandate;
  if public.record_regional_renewal_receipt(brand,'sub_Foreign',plan,first_debit,
      'subscription.pending','pending',observed,'evt_UnsignedScope',repeat('1',64))->>'status' is distinct from 'unmatched'
    or public.record_regional_renewal_receipt(brand,mandate,'plan_Foreign',first_debit,
      'subscription.pending','pending',observed,'evt_UnsignedScope',repeat('1',64))->>'status' is distinct from 'receipt_mismatch'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','pending',observed,'evt_UnsignedScope',repeat('1',64))->>'status' is distinct from 'receipt_mismatch'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.pending','pending',observed,'evt_SignedPending',repeat('1',64))->>'status' is distinct from 'await_cycle'
  then raise exception 'Intake did not isolate scope or wait for an eligible cycle'; end if;
  if not exists (select from teviq_billing_private.regional_renewal_receipts
    where body_digest=repeat('1',64) and paid_payment_id is null)
  then raise exception 'Intake did not preserve the signed receipt before an eligible cycle'; end if;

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
  begin
    perform public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('9',64),
      'inv_RegionalFailed','USD',2099,paid_end);
    raise exception 'An unsigned observation opened grace';
  exception when foreign_key_violation then
    null;
  end;
  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.pending','pending',observed,'evt_ChangedHeader',repeat('1',64))->>'status' is distinct from 'ready'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.pending','pending',observed,'evt_SignedPending',repeat('9',64))->>'status' is distinct from 'receipt_conflict'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','halted',observed,'evt_ChangedHeader',repeat('1',64))->>'status' is distinct from 'receipt_conflict'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'recorded'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed,repeat('1',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'already_recorded'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.pending','pending',observed,'evt_AnotherRetry',repeat('1',64))->>'status' is distinct from 'complete'
  then raise exception 'Exact renewal failure could not be recorded or replayed'; end if;
  access := public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture');
  if access->>'accessMode' is distinct from 'grace' or access->>'currency' is distinct from 'USD'
    or (access->>'checkoutBefore')::timestamptz is distinct from paid_end+interval '48 hours'
  then raise exception 'Grace did not preserve the exact prepaid-only cutoff and original currency'; end if;

  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.cancelled','cancelled',observed,'evt_SignedCancelled',repeat('2',64))->>'status' is distinct from 'ready'
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','halted',observed-interval '1 second','evt_SignedHalted',repeat('3',64))->>'status' is distinct from 'ready'
    or public.record_verified_regional_renewal_observation(brand,mandate,'cancelled',observed,repeat('2',64),
      null,null,null,null) is distinct from 'recorded'
    or public.record_verified_regional_renewal_observation(brand,mandate,'halted',observed-interval '1 second',repeat('3',64),
      'inv_RegionalFailed','USD',2099,paid_end) is distinct from 'recorded'
    or public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'A stale observation or equal-timestamp cancellation reopened grace'; end if;

  -- Move the fixture past 48h and use a genuinely newer failure.
  update teviq_billing_private.regional_paid_cycles set period_end=paid_end-interval '2 minutes'
    where payment_id='pay_SignedRegional';
  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','halted',observed+interval '1 second','evt_SignedHaltedLate',repeat('4',64))->>'status' is distinct from 'ready'
    or public.record_verified_regional_renewal_observation(brand,mandate,'halted',observed+interval '1 second',repeat('4',64),
      'inv_RegionalFailed','USD',2099,paid_end-interval '2 minutes') is distinct from 'recorded'
    or public.read_eligible_regional_prepaid_checkout(brand,actor,quote_id,'rzp_test_Fixture') is not null
    or (select count(*) from teviq_billing_private.regional_paid_cycles where provider_subscription_id=mandate)<>1
    or exists (select from public.ai_usage_cycles where brand_id=brand)
  then raise exception 'Grace extended the cutoff or created a funding cycle'; end if;

  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','halted',observed,'evt_SignedHaltedBeforeRenewal',repeat('5',64))->>'status' is distinct from 'ready'
    or public.record_regional_subscription_charge_receipt(brand,mandate,plan,
      'pay_SignedNewCycle','inv_SignedNewCycle','USD',2099,'evt_SignedNewCycle',repeat('6',64))->>'status' is distinct from 'ready'
    or public.record_verified_regional_paid_cycle(brand,mandate,'pay_SignedNewCycle','inv_SignedNewCycle',
      'USD',2099,paid_end-interval '2 minutes',paid_end,paid_end-interval '2 minutes','sha256:'||repeat('6',64))
      is distinct from 'recorded'
  then raise exception 'The signed replacement cycle fixture could not be recorded'; end if;
  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.halted','halted',observed,'evt_SignedHaltedBeforeRenewal',repeat('5',64))->>'status' is distinct from 'await_cycle'
    or (select paid_payment_id from teviq_billing_private.regional_renewal_receipts where body_digest=repeat('5',64))
      is distinct from 'pay_SignedRegional'
  then raise exception 'Retry rebound the signed receipt to a different paid cycle'; end if;
  begin
    perform public.record_verified_regional_renewal_observation(brand,mandate,'halted',observed,repeat('5',64),
      'inv_RegionalFailed','USD',2099,paid_end);
    raise exception 'The observation writer rebound receipt evidence to the replacement cycle';
  exception when foreign_key_violation then
    null;
  end;
end;
$regional_grace$;
