-- Continues the signed USD paid-cycle fixture within its existing rollback.
do $paid_included_allowance$
declare
  brand constant text := 'qa-regional-contract-global';
  payment constant text := 'pay_SignedRegional';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  historical_cycle constant uuid := '870e77a2-bdc4-4cb8-a11c-ab43d1682ab1';
  legacy_hold constant uuid := '870e77a2-bdc4-4cb8-a11c-ab43d1682ab2';
  anchor constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 hour';
  first_debit timestamptz;
  plan_expires_at timestamptz;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  projected jsonb;
begin
  if has_function_privilege('anon','teviq_billing_private.resolve_signed_regional_paid_included_allowance(text,text,text)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.resolve_signed_regional_paid_included_allowance(text,text,text)','execute')
    or has_function_privilege('service_role','teviq_billing_private.resolve_signed_regional_paid_included_allowance(text,text,text)','execute')
  then raise exception 'Included allowance evidence became directly callable by app roles'; end if;

  select * into strict cycle from teviq_billing_private.regional_paid_cycles where payment_id=payment;
  select expires_at into strict plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id='plan_QaRegionalGlobal';
  projected := teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget');
  if projected is distinct from jsonb_build_object('mode','active_paid','currency','USD','channel','widget',
      'contractRequestId',contract,'commercialVersion','credit-subscription-usd-v1','paidCyclePaymentId',payment,
      'periodStart',cycle.period_start,'periodEnd',cycle.period_end,'includedAllowanceTokens',1000000,
      'evidenceBefore',least(cycle.period_end,plan_expires_at))
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','whatsapp')->>'channel'
      is distinct from 'whatsapp'
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','instagram')->>'channel'
      is distinct from 'instagram'
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','email') is not null
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'INR','widget') is not null
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance('foreign','USD','widget') is not null
  then raise exception 'Signed original-currency paid allowance or channel scope was not exact: %',projected; end if;

  -- A prior, non-overlapping legacy cycle remains historical. No allowance is
  -- projected while any legacy cycle overlaps or a historical hold is unknown.
  insert into public.ai_usage_cycles (id,brand_id,period_start,period_end,included_allowance)
  values (historical_cycle,brand,cycle.period_start-interval '30 days',cycle.period_start,30000);
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is distinct from projected
  then raise exception 'Prior settled legacy history suppressed distinct current evidence'; end if;
  update public.ai_usage_cycles set period_end=cycle.period_start+interval '1 second' where id=historical_cycle;
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Overlapping legacy allowance could be consumed again regionally'; end if;
  update public.ai_usage_cycles set period_end=cycle.period_start where id=historical_cycle;
  insert into public.ai_wallet_reservations (id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,
    credit_reserved_subpaise,rate_subpaise_per_million,status)
  values (legacy_hold,brand,historical_cycle,'widget','fixture',1,1,0,199000000,'unknown');
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'An unresolved legacy hold was silently bridged'; end if;
  delete from public.ai_wallet_reservations where id=legacy_hold;

  insert into public.ai_trial_limits (brand_id,enabled,access_mode,starts_at,ends_at)
  values (brand,true,'trial',cycle.period_start,cycle.period_end);
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Trial access inherited an active paid allowance'; end if;
  delete from public.ai_trial_limits where brand_id=brand;

  update teviq_billing_private.regional_paid_cycles set included_tokens=1000001 where payment_id=payment;
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Unapproved allowance principal projected'; end if;
  update teviq_billing_private.regional_paid_cycles set included_tokens=cycle.included_tokens,
    receipt_reference='fixture-unverified-paid-allowance' where payment_id=payment;
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Unsigned paid evidence projected'; end if;
  update teviq_billing_private.regional_paid_cycles set receipt_reference=cycle.receipt_reference,
    period_start=clock_timestamp()+interval '1 hour',provider_paid_at=clock_timestamp()+interval '2 hours' where payment_id=payment;
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Future period or payment projected'; end if;
  update teviq_billing_private.regional_paid_cycles set period_start=cycle.period_start,
    provider_paid_at=cycle.provider_paid_at,period_end=anchor where payment_id=payment;
  select first_debit_at into strict first_debit from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=cycle.provider_subscription_id;

  if public.record_regional_renewal_receipt(brand,cycle.provider_subscription_id,'plan_QaRegionalGlobal',first_debit,
      'subscription.pending','pending',anchor+interval '1 minute','evt_RegionalIncludedGrace',repeat('7',64))->>'status'
      is distinct from 'ready'
    or public.record_verified_regional_renewal_observation(brand,cycle.provider_subscription_id,'pending',
      anchor+interval '1 minute',repeat('7',64),'inv_RegionalIncludedGraceUnpaid','USD',2099,anchor) is distinct from 'recorded'
  then raise exception 'Could not establish prepaid-only grace in the fixture'; end if;
  if teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','widget') is null
    or teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
  then raise exception 'Prepaid-only grace inherited recently ended included tokens'; end if;
  update teviq_billing_private.regional_paid_cycles set period_end=cycle.period_end where payment_id=payment;

  update public.client_workspace_owners set owner_user_id='user_RegionalIncludedSuccessor' where brand_id=brand;
  if teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'USD','widget') is not null
    or exists (select from public.ai_trial_limits where brand_id=brand)
    or exists (select from public.ai_usage_events where brand_id=brand)
    or exists (select from public.ai_wallet_reservations where brand_id=brand)
  then raise exception 'An owner change retained authority, or the lookup created entitlement or usage'; end if;
end;
$paid_included_allowance$;
