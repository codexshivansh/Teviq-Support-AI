-- Razorpay recurring payment token IDs can contain a literal dollar sign.
-- Keep the provider ID unique and preserve the original authorization checks.
alter table public.ai_wallet_auto_topup_consents
  drop constraint ai_wallet_auto_topup_consents_provider_token_id_check,
  add constraint ai_wallet_auto_topup_consents_provider_token_id_check
    check (provider_token_id ~ '^token_[A-Za-z0-9$]+$');

create or replace function public.bind_verified_wallet_auto_topup_authorization(
  p_id uuid, p_brand text, p_owner text, p_currency text, p_customer text,
  p_token text, p_registration_payment text, p_max_debit bigint,
  p_authorized_at timestamptz, p_expires_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner;
  if consent.disabled_at is not null then raise exception 'wallet_auto_topup_disabled'; end if;
  if p_currency is distinct from consent.currency
      or coalesce(p_customer, '') !~ '^cust_[A-Za-z0-9]+$'
      or coalesce(p_token, '') !~ '^token_[A-Za-z0-9$]+$'
      or coalesce(p_registration_payment, '') !~ '^pay_[A-Za-z0-9]+$'
      or p_max_debit is null or p_max_debit < consent.total_paise
      or p_authorized_at is null or p_authorized_at < date_trunc('second', consent.consented_at)
      or p_expires_at is null or not isfinite(p_expires_at) then
    raise exception 'wallet_auto_topup_authorization_evidence_mismatch';
  end if;
  if consent.verified_at is not null then
    if (consent.provider_customer_id, consent.provider_token_id, consent.provider_registration_payment_id,
        consent.provider_max_debit_paise, consent.provider_authorized_at, consent.provider_expires_at)
        is distinct from (p_customer, p_token, p_registration_payment, p_max_debit, p_authorized_at, p_expires_at) then
      raise exception 'wallet_auto_topup_authorization_conflict';
    end if;
    return 'already_verified';
  end if;
  observed_at := clock_timestamp();
  if p_expires_at <= observed_at or p_authorized_at > observed_at then
    raise exception 'wallet_auto_topup_authorization_evidence_mismatch';
  end if;
  update public.ai_wallet_auto_topup_consents set provider_customer_id = p_customer, provider_token_id = p_token,
    provider_registration_payment_id = p_registration_payment, provider_max_debit_paise = p_max_debit,
    provider_authorized_at = p_authorized_at, provider_expires_at = p_expires_at, verified_at = observed_at
    where id = p_id;
  return 'verified';
end $$;
