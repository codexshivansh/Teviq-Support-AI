-- Preserve the token format already accepted by wallet enrollment and Razorpay cancellation.
alter table public.ai_wallet_auto_topup_registrations
  drop constraint ai_wallet_auto_topup_registrations_late_token_id_check,
  add constraint ai_wallet_auto_topup_registrations_late_token_id_check
    check (late_token_id ~ '^token_[A-Za-z0-9$]+$');

create or replace function public.reconcile_late_wallet_mandate(
  p_id uuid, p_brand text, p_owner text, p_order text, p_customer text,
  p_payment text, p_token text, p_provider_status text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  registration public.ai_wallet_auto_topup_registrations%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict registration from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if registration.checkout_kind <> 'standard_checkout' or consent.verified_at is not null
    or registration.late_payment_id is null or p_payment is distinct from registration.late_payment_id
    or p_order is distinct from registration.provider_order_id or p_customer is distinct from registration.provider_customer_id
    or coalesce(p_token,'') !~ '^token_[A-Za-z0-9$]+$'
    or (registration.late_token_id is not null and registration.late_token_id is distinct from p_token)
    or coalesce(p_provider_status,'') not in ('initiated','confirmed','paused','cancellation_initiated','cancelled','rejected')
    or exists (select 1 from public.ai_wallet_auto_topup_consents where provider_token_id = p_token) then
    raise exception 'wallet_late_mandate_evidence_mismatch';
  end if;
  if registration.late_token_closed_at is not null then return 'closed'; end if;

  observed_at := clock_timestamp();
  if p_provider_status in ('cancelled','rejected') then
    update public.ai_wallet_auto_topup_registrations set late_token_id = p_token,
      late_token_closed_at = observed_at, late_token_terminal_status = p_provider_status where consent_id = p_id;
    update public.ai_wallet_auto_topup_consents set disabled_at = observed_at, disabled_by = 'system:late-wallet-mandate'
      where id = p_id and disabled_at is null;
    return 'closed';
  end if;
  if registration.late_revocation_requested_at > observed_at - interval '60 seconds' then return 'pending'; end if;
  update public.ai_wallet_auto_topup_registrations set late_token_id = p_token,
    late_revocation_requested_at = observed_at where consent_id = p_id;
  return 'claimed';
end $$;
