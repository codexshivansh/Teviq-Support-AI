-- Continue the signed regional USD paid-cycle fixture inside its rollback.
do $regional_daily_safety$
declare
  brand constant text := 'qa-regional-contract-global';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  payment constant text := 'pay_SignedRegional';
  signed_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  projected jsonb;
begin
  if has_function_privilege('anon','teviq_billing_private.resolve_regional_paid_daily_safety(text,text,uuid,text)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.resolve_regional_paid_daily_safety(text,text,uuid,text)','execute')
    or has_function_privilege('service_role','teviq_billing_private.resolve_regional_paid_daily_safety(text,text,uuid,text)','execute')
  then raise exception 'Daily safety evidence became directly callable by app roles'; end if;
  select * into strict signed_cycle from teviq_billing_private.regional_paid_cycles where payment_id=payment;
  if exists (select from public.ai_trial_limits where brand_id=brand)
  then raise exception 'The signed regional paid fixture must have no legacy AI access row'; end if;

  projected := teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment);
  if projected is distinct from jsonb_build_object(
      'contractRequestId',contract,'paidCyclePaymentId',payment,'commercialVersion','credit-subscription-usd-v1',
      'currency','USD','maxCallsPerDay',30,'maxTokensPerDay',30000)
    or teviq_billing_private.resolve_regional_paid_daily_safety(brand,'INR',contract,payment) is not null
    or teviq_billing_private.resolve_regional_paid_daily_safety('foreign','USD',contract,payment) is not null
    or teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',gen_random_uuid(),payment) is not null
    or teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,'pay_WrongCycle') is not null
  then raise exception 'Regional defaults or original currency, contract and paid-cycle identity were not exact'; end if;

  insert into public.ai_trial_limits (brand_id,enabled,access_mode,no_cap,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
  values (brand,true,'paid',false,signed_cycle.period_start,signed_cycle.period_end,11,24000);
  projected := teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment);
  if (projected->>'maxCallsPerDay',projected->>'maxTokensPerDay') is distinct from ('11','24000')
  then raise exception 'A stricter applicable paid safety row was ignored'; end if;
  update public.ai_trial_limits set max_calls_per_day=60,max_tokens_per_day=36000 where brand_id=brand;
  projected := teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment);
  if (projected->>'maxCallsPerDay',projected->>'maxTokensPerDay') is distinct from ('30','30000')
  then raise exception 'The legacy acceptance override widened the regional daily safety ceiling'; end if;
  update public.ai_trial_limits set enabled=false where brand_id=brand;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
  then raise exception 'A disabled workspace retained regional safety evidence'; end if;
  update public.ai_trial_limits set enabled=true,access_mode='trial' where brand_id=brand;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
  then raise exception 'A legacy trial policy was interpreted as a paid override'; end if;
  update public.ai_trial_limits set access_mode='paid',ends_at=signed_cycle.period_end+interval '1 second' where brand_id=brand;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
  then raise exception 'A conflicting paid interval was interpreted as a paid override'; end if;
  delete from public.ai_trial_limits where brand_id=brand;

  insert into teviq_billing_private.regional_paid_cycles
    (payment_id,invoice_id,provider_subscription_id,currency,total_minor,included_tokens,period_start,period_end,provider_paid_at,receipt_reference)
  values ('pay_UnsignedNewCycle','inv_UnsignedNewCycle',signed_cycle.provider_subscription_id,'USD',2099,1000000,
    signed_cycle.period_start+interval '1 minute',signed_cycle.period_end+interval '30 days',
    signed_cycle.period_start+interval '1 minute','fixture-unsigned-new-cycle');
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,'pay_UnsignedNewCycle') is not null
    or teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
  then raise exception 'A newer unsigned cycle obtained evidence or fell back to the previous paid cycle'; end if;
  delete from teviq_billing_private.regional_paid_cycles where payment_id='pay_UnsignedNewCycle';

  update teviq_billing_private.regional_paid_cycles set period_end=clock_timestamp()-interval '1 hour' where payment_id=payment;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment)->>'maxTokensPerDay' is distinct from '30000'
    or teviq_billing_private.resolve_signed_regional_ai_grace(brand,'USD','whatsapp') is not null
  then raise exception 'Daily safety alone granted grace or withheld the prior signed anchor'; end if;
  update teviq_billing_private.regional_paid_cycles set period_start=clock_timestamp()-interval '30 days',
    provider_paid_at=clock_timestamp()-interval '29 days',period_end=clock_timestamp()-interval '48 hours' where payment_id=payment;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
  then raise exception 'Daily safety prolonged the signed anchor beyond the grace boundary'; end if;
  update teviq_billing_private.regional_paid_cycles
    set period_start=signed_cycle.period_start,period_end=signed_cycle.period_end,provider_paid_at=signed_cycle.provider_paid_at
    where payment_id=payment;

  update public.client_workspace_owners set owner_user_id='user_RegionalDailySafetySuccessor' where brand_id=brand;
  if teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',contract,payment) is not null
    or exists (select from public.ai_trial_limits where brand_id=brand)
    or exists (select from public.ai_usage_events where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
    or exists (select from public.ai_wallet_reservations where brand_id=brand)
  then raise exception 'A changed owner retained daily safety authority or the lookup created access or usage state'; end if;
end;
$regional_daily_safety$;
