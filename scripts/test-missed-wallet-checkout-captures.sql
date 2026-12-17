-- Run in a rollback transaction using synthetic provider references.
do $$
<<fixture>>
declare
  scenario text;
  suffix text;
  brand text;
  owner_id text;
  provider_subscription text;
  provider_order text;
  provider_customer text;
  provider_payment text;
  subscription_id uuid;
  consent_id uuid;
  start_at constant timestamptz := date_trunc('second', now()) - interval '1 day';
  expiry timestamptz;
  job record;
  cooldown timestamptz;
begin
  if has_function_privilege('anon','public.claim_unresolved_wallet_checkout_recovery(text)','execute')
    or has_function_privilege('authenticated','public.claim_unresolved_wallet_checkout_recovery(text)','execute')
    or not has_function_privilege('service_role','public.claim_unresolved_wallet_checkout_recovery(text)','execute')
  then raise exception 'Unexpected checkout recovery grants'; end if;

  foreach scenario in array array['disabled','expired','known','closed','available','unopened','transferred','mandate-expired']
  loop
    subscription_id := gen_random_uuid();
    consent_id := gen_random_uuid();
    suffix := replace(subscription_id::text, '-', '');
    brand := 'qa-wallet-checkout-' || suffix;
    owner_id := 'qa-wallet-owner-' || suffix;
    provider_subscription := 'sub_CheckoutRecovery' || suffix;
    provider_order := 'order_CheckoutRecovery' || suffix;
    provider_customer := 'cust_CheckoutRecovery' || suffix;
    provider_payment := 'pay_CheckoutRecovery' || suffix;
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values(brand,'Synthetic checkout recovery','Fashion','English',false);
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
      trial_started_at,trial_ends_at,access_started_at,consent_version)
    values(subscription_id,brand,owner_id,'starter-test-v1','plan_QaCheckoutRecovery',provider_subscription,
      'active',99900,'INR','["widget"]',30,30000,start_at-interval '78 hours',
      start_at,start_at-interval '72 hours','synthetic-wallet-db-test');
    perform public.apply_subscription_payment_with_usage_cycle(subscription_id,provider_subscription,
      'pay_CheckoutCycle' || suffix,'inv_CheckoutCycle' || suffix,99900,'INR',start_at,start_at+interval '1 month',start_at);
    if public.claim_wallet_standard_checkout(consent_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
      'wallet-auto-topup-v1') <> 'claimed' then raise exception 'Could not prepare checkout'; end if;
    select r.mandate_expires_at into strict expiry from public.ai_wallet_auto_topup_registrations r
      where r.consent_id=fixture.consent_id;
    perform public.bind_wallet_standard_checkout(consent_id,brand,owner_id,provider_order,provider_customer,11800,expiry);
    if scenario <> 'unopened' then
      perform public.open_wallet_standard_checkout(consent_id,brand,owner_id,provider_order);
    end if;
    if scenario not in ('expired','available') then
      perform public.disable_wallet_auto_topup(consent_id,brand,owner_id);
    end if;
    if scenario in ('expired','mandate-expired') then
      update public.ai_wallet_auto_topup_registrations r
        set created_at=start_at-interval '1 hour', bound_at=start_at, checkout_opened_at=start_at,
            checkout_expires_at=start_at+interval '1 hour',
            mandate_expires_at=case when scenario='mandate-expired' then start_at+interval '2 hours' else r.mandate_expires_at end
        where r.consent_id=fixture.consent_id;
    end if;
    if scenario in ('known','closed') then
      if public.verify_wallet_standard_checkout(consent_id,brand,owner_id,provider_order,provider_customer,
        p_token => null, p_payment => provider_payment,
        p_payment_at => date_trunc('second',clock_timestamp()), p_expiry => null) <> 'review_required'
      then raise exception 'Late payment must remain under review'; end if;
    end if;
    if scenario = 'closed' then
      perform public.reconcile_late_wallet_mandate(consent_id,brand,owner_id,provider_order,provider_customer,
        provider_payment,'token_ClosedCheckout' || suffix,'cancelled');
    end if;
    if scenario = 'transferred' then
      update public.billing_subscriptions s set owner_user_id=owner_id || '-successor' where s.id=subscription_id;
    end if;

    set local role service_role;
    if scenario in ('disabled','expired','known') then
      select * into strict job from public.claim_unresolved_wallet_checkout_recovery(brand);
      if job.order_id is distinct from provider_order or job.payment_id is distinct from
        (case when scenario = 'known' then provider_payment else null end)
        or exists (select 1 from public.claim_unresolved_wallet_checkout_recovery(brand))
        or exists (select 1 from public.claim_late_wallet_mandate_recovery(brand))
      then raise exception 'Unexpected recovery claim or duplicate for %', scenario; end if;
      select r.late_recovery_next_at into strict cooldown from public.ai_wallet_auto_topup_registrations r
        where r.consent_id=fixture.consent_id;
      if cooldown <= clock_timestamp() + (case when scenario='known' then interval '4 minutes' else interval '29 minutes' end)
        or cooldown > clock_timestamp() + (case when scenario='known' then interval '5 minutes' else interval '30 minutes' end)
      then raise exception 'Invalid claim cooldown for %', scenario; end if;
      if exists (select 1 from public.ai_wallet_auto_topup_consents c where c.id=consent_id and c.verified_at is not null)
        or exists (select 1 from public.ai_wallet_auto_topup_registrations r
          where r.consent_id=fixture.consent_id and r.late_token_closed_at is not null)
      then raise exception 'Scheduling fabricated authorization or closure for %', scenario; end if;
    elsif exists (select 1 from public.claim_unresolved_wallet_checkout_recovery(brand)) then
      raise exception 'Ineligible checkout entered recovery for %', scenario;
    end if;
    reset role;
  end loop;
end $$;
