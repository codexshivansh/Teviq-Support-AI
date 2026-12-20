do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-credit-paid-'||tag;
  fixture_subscription uuid := gen_random_uuid();
  provider text := 'sub_CreditCycles'||tag;
  first_due timestamptz := date_trunc('second',now())-interval '33 days';
  renewal_due timestamptz := first_due+interval '1 month';
  paid_through timestamptz := renewal_due+interval '1 month';
  result text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Single plan paid cycles QA','fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
    consent_version,trial_started_at,trial_ends_at,access_started_at,provider_start_at,provider_status)
    values(fixture_subscription,brand,'user_CreditCycles'||tag,'credit-subscription-inr-v1','plan_QaCreditCycles',
      provider,99900,'INR','["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',
      first_due-interval '78 hours',first_due,first_due-interval '75 hours',first_due,'active');

  set local role service_role;
  if public.subscription_token_allowance('credit-subscription-inr-v1',true) is not null then
    raise exception 'The new plan inherited an unapproved trial allowance';
  end if;
  result := public.apply_subscription_payment_with_usage_cycle(
    fixture_subscription,provider,'pay_CreditFirst'||tag,'inv_CreditFirst'||tag,99900,'INR',
    first_due,renewal_due,first_due);
  if result <> 'paid' then raise exception 'First verified payment did not post'; end if;
  result := public.apply_subscription_payment_with_usage_cycle(
    fixture_subscription,provider,'pay_CreditRenewal'||tag,'inv_CreditRenewal'||tag,99900,'INR',
    renewal_due,paid_through,renewal_due);
  if result <> 'paid' then raise exception 'Verified renewal did not post'; end if;
  result := public.apply_subscription_payment_with_usage_cycle(
    fixture_subscription,provider,'pay_CreditRenewal'||tag,'inv_CreditRenewal'||tag,99900,'INR',
    renewal_due,paid_through,renewal_due);
  if result <> 'already_applied' then raise exception 'Verified renewal replay was not idempotent'; end if;
  reset role;

  if (select count(*) from public.ai_usage_cycles where subscription_id=fixture_subscription)<>2
    or (select count(*) from public.ai_usage_cycles c join public.billing_subscription_payments p
        on p.subscription_id=c.subscription_id and p.payment_id=c.source_payment_id
        and p.period_start=c.period_start and p.period_end=c.period_end
      where c.subscription_id=fixture_subscription and c.cycle_kind='paid'
        and c.included_allowance=1000000 and p.amount_paise=99900)<>2
    or not exists(select from public.ai_trial_limits where brand_id=brand and access_mode='paid'
      and max_tokens_per_day=30000 and max_calls_per_day=30)
    or not (public.billing_channel_allowed(brand,'widget') and public.billing_channel_allowed(brand,'whatsapp')
      and public.billing_channel_allowed(brand,'instagram')) then
    raise exception 'Single plan charge or renewal produced incorrect allowances or channel entitlement';
  end if;
end;
$$;
