-- Continue the signed regional paid cycle fixture inside its existing rollback.
do $signed_ai_grace$
declare
  brand constant text := 'qa-regional-contract-global';
  mandate constant text := 'sub_RegionalSignedUSD';
  plan constant text := 'plan_QaRegionalGlobal';
  paid_until constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 hour';
  observed_at constant timestamptz := paid_until+interval '1 minute';
  digest constant text := repeat('e',64);
  first_debit timestamptz;
  expiry timestamptz;
  access jsonb;
begin
  if has_function_privilege('anon','teviq_billing_private.resolve_signed_regional_ai_grace(text,text,text)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.resolve_signed_regional_ai_grace(text,text,text)','execute')
    or has_function_privilege('service_role','teviq_billing_private.resolve_signed_regional_ai_grace(text,text,text)','execute')
  then raise exception 'The signed evidence helper is directly app-callable'; end if;

  update teviq_billing_private.regional_paid_cycles set
    period_start=paid_until-interval '30 days',period_end=paid_until,
    provider_paid_at=paid_until-interval '30 days' where payment_id='pay_SignedRegional';
  select first_debit_at into strict first_debit from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=mandate;
  select expires_at into strict expiry from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=plan;

  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
    or public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.pending','pending',observed_at,'evt_RegionalAiGracePending',digest)->>'status' is distinct from 'ready'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',observed_at,digest,
      'inv_RegionalAiGraceFailure','USD',2099,paid_until) is distinct from 'recorded'
  then raise exception 'Unsigned, receipt-only or exact verified grace was misclassified'; end if;

  access := teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget');
  if (access->>'mode',access->>'currency',access->>'channel',access->>'paidCyclePaymentId',
      access->>'signedRenewalDigest',(access->>'graceEndsAt')::timestamptz,(access->>'evidenceBefore')::timestamptz)
    is distinct from ('prepaid_only_grace','USD','widget','pay_SignedRegional',digest,
      paid_until+interval '48 hours',least(expiry,paid_until+interval '48 hours'))
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','whatsapp')->>'channel' is distinct from 'whatsapp'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','instagram')->>'channel' is distinct from 'instagram'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','email') is not null
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'INR','widget') is not null
    or teviq_billing_private.resolve_signed_regional_ai_grace('qa-regional-contract-india','USD','widget') is not null
  then raise exception 'Original-currency evidence, current channel scope or cutoff was lost: %',access; end if;

  insert into public.ai_trial_limits (brand_id,enabled) values (brand,false);
  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'Disabled AI workspace obtained regional financial evidence'; end if;
  delete from public.ai_trial_limits where brand_id=brand;
  update public.client_workspace_owners set owner_user_id='user_RegionalAiGraceNewOwner' where brand_id=brand;
  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'Former owner terms continued to establish authority after transfer'; end if;
  update public.client_workspace_owners set owner_user_id='user_RegionalContractglobal' where brand_id=brand;

  select expires_at into expiry from teviq_billing_private.regional_credit_test_plan_attestations where provider_plan_id=plan;
  update teviq_billing_private.regional_credit_test_plan_attestations set expires_at=clock_timestamp()
    where provider_plan_id=plan;
  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'Expired plan evidence prolonged grace'; end if;
  update teviq_billing_private.regional_credit_test_plan_attestations set expires_at=expiry where provider_plan_id=plan;

  update teviq_billing_private.regional_paid_cycles set period_end=clock_timestamp()-interval '48 hours'
    where payment_id='pay_SignedRegional';
  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'Paid-cycle evidence extended the 48-hour grace cutoff'; end if;
  update teviq_billing_private.regional_paid_cycles set period_end=paid_until where payment_id='pay_SignedRegional';

  if public.record_regional_subscription_charge_receipt(brand,mandate,plan,
    'pay_RegionalAiGraceRecovery','inv_RegionalAiGraceFailure','USD',2099,'evt_RegionalAiGraceRecovery',repeat('f',64))->>'status'
    is distinct from 'ready'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'A signed renewal charge awaiting provider verification did not hold grace'; end if;
  delete from teviq_billing_private.regional_subscription_charge_receipts where body_digest=repeat('f',64);

  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
      'subscription.cancelled','cancelled',observed_at,'evt_RegionalAiGraceCancel',repeat('f',64))->>'status' is distinct from 'ready'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
    or public.record_verified_regional_renewal_observation(brand,mandate,'cancelled',observed_at,repeat('f',64),
      null,null,null,null) is distinct from 'recorded'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is not null
  then raise exception 'Equal-time cancellation did not fence stale grace evidence'; end if;

  if exists (select from public.ai_usage_events where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
    or exists (select from public.ai_wallet_reservations where brand_id=brand)
  then raise exception 'The grace projection generated a funded reservation or legacy wallet hold'; end if;
end;
$signed_ai_grace$;
