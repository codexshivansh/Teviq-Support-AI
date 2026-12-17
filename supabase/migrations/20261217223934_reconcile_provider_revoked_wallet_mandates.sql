-- Confirm a Razorpay-side cancellation even when Teviq has no local disable request.
-- Use the existing lock order and retain every debit already claimed for dispatch.
create or replace function public.reconcile_wallet_mandate_revocation(
  p_id uuid, p_brand text, p_owner text, p_customer text, p_token text, p_provider_cancelled boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner for update;
  if consent.verified_at is null or p_provider_cancelled is null
    or consent.provider_customer_id is distinct from p_customer or consent.provider_token_id is distinct from p_token
    or not exists (
      select 1 from public.ai_wallet_auto_topup_registrations registration
      where registration.consent_id = consent.id and registration.provider_customer_id = p_customer
    )
    or (not p_provider_cancelled and consent.disabled_at is null)
  then raise exception 'wallet_auto_topup_revocation_evidence_mismatch'; end if;
  if consent.provider_revoked_at is not null then return 'confirmed'; end if;

  observed_at := clock_timestamp();
  if p_provider_cancelled then
    update public.ai_wallet_auto_topup_consents
    set disabled_at = coalesce(disabled_at, observed_at),
        disabled_by = coalesce(disabled_by, 'system:razorpay-mandate-cancelled'),
        provider_revoked_at = observed_at
    where id = p_id;
    if consent.disabled_at is null then
      update public.ai_wallet_auto_topup_reservations set released_at = observed_at
      where brand_id = p_brand and consent_id = p_id and released_at is null
        and completed_at is null and dispatch_claimed_at is null;
    end if;
    return 'confirmed';
  end if;
  if consent.provider_revocation_requested_at > observed_at - interval '60 seconds' then return 'pending'; end if;
  update public.ai_wallet_auto_topup_consents set provider_revocation_requested_at = observed_at where id = p_id;
  return 'claimed';
end $$;
