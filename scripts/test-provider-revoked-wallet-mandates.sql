-- Run in a rollback transaction. All provider references are synthetic.
do $$
<<fixture>>
declare
  suffix text;
  brand text;
  owner_id text;
  customer text;
  token text;
  plan_mandate text;
  debit_order text;
  notice_id text;
  trial_end constant timestamptz := date_trunc('second', now()) - interval '1 day';
  noticed_at constant timestamptz := date_trunc('second', now()) - interval '26 hours';
  delivered_at constant bigint := extract(epoch from noticed_at)::bigint;
  subscription_id uuid;
  consent_id uuid;
  cycle_id uuid;
  reservation_id uuid;
  replacement_id uuid;
  authorized_at timestamptz;
  checkout_expires timestamptz;
  mandate_expires timestamptz;
  disabled_by_expected text;
  revoked_at timestamptz;
  released_at_expected timestamptz;
  recovery_job record;
  scenario text;
  outcome text;
begin
  if has_function_privilege('anon','public.reconcile_wallet_mandate_revocation(uuid,text,text,text,text,boolean)','execute')
    or has_function_privilege('authenticated','public.reconcile_wallet_mandate_revocation(uuid,text,text,text,text,boolean)','execute')
    or not has_function_privilege('service_role','public.reconcile_wallet_mandate_revocation(uuid,text,text,text,text,boolean)','execute')
  then raise exception 'Unexpected wallet revocation grants'; end if;
  if has_function_privilege('authenticated','public.wallet_auto_topup_pending_mandate_revocation(text,text,uuid)','execute')
    or not has_function_privilege('service_role','public.wallet_auto_topup_pending_mandate_revocation(text,text,uuid)','execute')
  then raise exception 'Unexpected wallet replacement lookup grants'; end if;
  if has_function_privilege('anon','public.claim_verified_wallet_mandate_recovery(text)','execute')
    or has_function_privilege('authenticated','public.claim_verified_wallet_mandate_recovery(text)','execute')
    or not has_function_privilege('service_role','public.claim_verified_wallet_mandate_recovery(text)','execute')
  then raise exception 'Unexpected verified mandate recovery grants'; end if;

  foreach scenario in array array['reserved','submitted','owner-disabled','expired']
  loop
    subscription_id := gen_random_uuid();
    consent_id := gen_random_uuid();
    reservation_id := gen_random_uuid();
    replacement_id := gen_random_uuid();
    suffix := replace(subscription_id::text, '-', '');
    brand := 'qa-wallet-revoked-' || suffix;
    owner_id := 'qa-wallet-owner-' || suffix;
    customer := 'cust_Revoked' || suffix;
    token := 'token_Revoked$' || suffix;
    plan_mandate := 'sub_WalletRevocation' || suffix;
    debit_order := 'order_WalletRecharge' || suffix;
    notice_id := 'notification_WalletRecharge' || suffix;
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Synthetic wallet revocation verification','Fashion','English',false);
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
      trial_started_at,trial_ends_at,access_started_at,consent_version)
    values(subscription_id,brand,owner_id,'starter-test-v1','plan_QaWalletRevocation',plan_mandate,
      'active',99900,'INR','["widget"]',30,30000,trial_end-interval '78 hours',
      trial_end,trial_end-interval '72 hours','synthetic-wallet-db-test');
    perform public.apply_subscription_payment_with_usage_cycle(subscription_id,plan_mandate,
      'pay_WalletRevocation' || suffix,'inv_WalletRevocation' || suffix,99900,'INR',trial_end,trial_end+interval '1 month',trial_end);
    select c.id into strict cycle_id from public.ai_usage_cycles c
      where c.brand_id=brand and c.source_payment_id='pay_WalletRevocation' || suffix;
    perform public.post_wallet_credit(gen_random_uuid(),brand,'synthetic-revocation-balance:' || suffix,100000000);
    if public.claim_wallet_auto_topup_registration(consent_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
       'wallet-auto-topup-v1') <> 'claimed' then raise exception 'Unable to prepare consent'; end if;
    select checkout_expires_at,mandate_expires_at into strict checkout_expires,mandate_expires
      from public.ai_wallet_auto_topup_registrations registration where registration.consent_id=fixture.consent_id;
    perform public.bind_wallet_auto_topup_registration_link(consent_id,brand,owner_id,'inv_WalletAuthorization' || suffix,
      'order_WalletAuthorization' || suffix,customer,checkout_expires,mandate_expires,11800);
    -- Provider authorization follows the consent and checkout bind, even across a clock-second boundary.
    authorized_at := date_trunc('second', clock_timestamp());
    perform public.bind_verified_wallet_auto_topup_authorization(consent_id,brand,owner_id,'INR',customer,token,
      'pay_WalletAuthorization' || suffix,11800,authorized_at,mandate_expires);
    insert into public.ai_wallet_auto_topup_reservations(id,brand_id,consent_id,cycle_id,currency,net_paise,tax_paise,
      reserved_at,provider_order_id,provider_order_bound_at,notice_create_claimed_at,notice_payment_after,
      provider_notice_id,notice_delivered_at,notice_verified_at)
    values(reservation_id,brand,consent_id,cycle_id,'INR',10000,1800,noticed_at,debit_order,noticed_at,noticed_at,
      delivered_at+90000,notice_id,delivered_at,clock_timestamp());
    if scenario = 'submitted' and public.claim_wallet_auto_topup_recurring_payment(
      reservation_id,brand,debit_order,customer,token,notice_id,delivered_at
    ) <> 'claimed' then raise exception 'Could not prepare a claimed debit'; end if;
    if scenario in ('owner-disabled','expired') then
      perform public.disable_wallet_auto_topup(consent_id,brand,owner_id);
      disabled_by_expected := owner_id;
    else
      disabled_by_expected := 'system:razorpay-mandate-cancelled';
    end if;

    set local role service_role;
    if scenario = 'owner-disabled' then
      if public.wallet_auto_topup_pending_mandate_revocation(brand,owner_id,null) is distinct from consent_id
        or public.wallet_auto_topup_pending_mandate_revocation(brand,'foreign-owner',null) is not null
        or public.wallet_auto_topup_setup_block(brand,owner_id,null) is distinct from 'earlier_mandate_revocation_unconfirmed'
        or public.claim_wallet_auto_topup_registration(replacement_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
          'wallet-auto-topup-v1') is distinct from 'earlier_mandate_revocation_unconfirmed'
        or public.claim_wallet_standard_checkout(replacement_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
          'wallet-auto-topup-v1') is distinct from 'earlier_mandate_revocation_unconfirmed'
      then raise exception 'An unconfirmed prior mandate allowed a replacement or a cross-owner read'; end if;
      if exists (select 1 from public.ai_wallet_auto_topup_consents c where c.id=replacement_id)
      then raise exception 'Unexpected replacement consent while cancellation pending'; end if;
    end if;
    if scenario = 'expired' then
      reset role;
      update public.ai_wallet_auto_topup_consents
        set consented_at=trial_end,provider_authorized_at=trial_end,verified_at=trial_end,
            provider_expires_at=trial_end+interval '1 hour' where id=consent_id;
      set local role service_role;
      if exists (select 1 from public.claim_verified_wallet_mandate_recovery(brand))
        or public.wallet_auto_topup_pending_mandate_revocation(brand,owner_id,null) is not null
        or public.wallet_auto_topup_setup_block(brand,owner_id,null) is not null
        or public.claim_wallet_standard_checkout(replacement_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
          'wallet-auto-topup-v1') is distinct from 'claimed'
      then raise exception 'A previously verified expiry should permit a replacement'; end if;
      reset role;
      continue;
    end if;
    if exists (select 1 from public.claim_verified_wallet_mandate_recovery(brand || '-foreign'))
    then raise exception 'A recovery claim crossed tenant scope'; end if;
    select * into strict recovery_job from public.claim_verified_wallet_mandate_recovery(brand);
    if recovery_job.consent_id <> consent_id or recovery_job.owner_user_id <> owner_id
      or exists (select 1 from public.claim_verified_wallet_mandate_recovery(brand))
    then raise exception 'The verified mandate claim returned the wrong identity or skipped the cooldown'; end if;
    if scenario = 'reserved' then
      begin
        perform public.reconcile_wallet_mandate_revocation(consent_id,brand,'other-owner',customer,token,true);
        raise exception 'Unexpected cross-owner revocation';
      exception when no_data_found then null;
      end;
      begin
        perform public.reconcile_wallet_mandate_revocation(consent_id,brand,owner_id,customer,'token_Other',true);
        raise exception 'Unexpected mismatched token mutation';
      exception when raise_exception then
        if sqlerrm <> 'wallet_auto_topup_revocation_evidence_mismatch' then raise; end if;
      end;
      begin
        perform public.reconcile_wallet_mandate_revocation(consent_id,brand,owner_id,customer,token,false);
        raise exception 'Unexpected provider cancellation claim on enabled consent';
      exception when raise_exception then
        if sqlerrm <> 'wallet_auto_topup_revocation_evidence_mismatch' then raise; end if;
      end;
    end if;
    outcome := public.reconcile_wallet_mandate_revocation(consent_id,brand,owner_id,customer,token,true);
    reset role;
    if outcome <> 'confirmed' then raise exception 'Expected verified cancellation'; end if;

    select c.provider_revoked_at, r.released_at into strict revoked_at, released_at_expected
    from public.ai_wallet_auto_topup_consents c join public.ai_wallet_auto_topup_reservations r on r.consent_id=c.id
    where c.id=fixture.consent_id and c.disabled_by=disabled_by_expected and c.disabled_at is not null
      and c.provider_revocation_requested_at is null and r.id=reservation_id;
    if revoked_at is null or (released_at_expected is null) <> (scenario = 'submitted') then
      raise exception 'Incorrect release or revocation outcome for %', scenario;
    end if;
    if scenario = 'reserved' and public.claim_wallet_auto_topup_recurring_payment(
      reservation_id,brand,debit_order,customer,token,notice_id,delivered_at
    ) <> 'closed' then raise exception 'Revoked consent allowed dispatch'; end if;
    if scenario = 'owner-disabled' and (
      public.wallet_auto_topup_setup_block(brand,owner_id,null) is not null
      or public.claim_wallet_standard_checkout(replacement_id,brand,owner_id,15000,10000,'qa-v1',1800,11800,25000,
        'wallet-auto-topup-v1') is distinct from 'claimed'
    ) then raise exception 'Provider-confirmed revocation should permit a replacement'; end if;
    perform public.reconcile_wallet_mandate_revocation(consent_id,brand,owner_id,customer,token,true);
    update public.ai_wallet_auto_topup_consents set verified_mandate_recovery_next_at=clock_timestamp() - interval '1 second'
      where id=consent_id;
    if exists (select 1 from public.claim_verified_wallet_mandate_recovery(brand))
    then raise exception 'A revoked mandate was requeued'; end if;
    if not exists (select 1 from public.ai_wallet_auto_topup_consents c where c.id=consent_id and c.provider_revoked_at=revoked_at)
      or not exists (select 1 from public.ai_wallet_auto_topup_reservations r where r.id=reservation_id
        and r.released_at is not distinct from released_at_expected and r.provider_payment_id is null)
      or not exists (select 1 from public.ai_credit_accounts a where a.brand_id=brand and a.available_subpaise=100000000)
      or (select count(*) from public.ai_credit_ledger l where l.brand_id=brand) <> 1
      or public.reserve_wallet_auto_topup_budget(gen_random_uuid(),brand,consent_id) <> 'authorization_required'
    then raise exception 'Replay, balance or future debit check failed for %', scenario; end if;
  end loop;
end $$;
