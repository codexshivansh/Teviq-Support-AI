-- A wallet mandate is separate from the subscription and manual recharges.
-- A pending consent cannot authorize a debit. Only verified provider evidence
-- can bind it. These routines do not post credit or dispatch provider calls.
create table public.ai_wallet_auto_topup_consents (
  id uuid primary key,
  subscription_id uuid not null references public.billing_subscriptions(id),
  brand_id text not null references public.brands(id),
  owner_user_id text not null check (length(btrim(owner_user_id)) > 0),
  currency text not null check (currency = 'INR'),
  threshold_paise bigint not null check (threshold_paise >= 0),
  net_paise bigint not null check (net_paise between 10000 and 922337203685477),
  tax_policy_version text not null check (tax_policy_version ~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$'),
  tax_basis_points integer not null check (tax_basis_points between 0 and 10000),
  tax_paise bigint generated always as ((net_paise * tax_basis_points + 5000) / 10000) stored,
  total_paise bigint generated always as (net_paise + (net_paise * tax_basis_points + 5000) / 10000) stored,
  cycle_cap_paise bigint not null check (cycle_cap_paise > 0),
  consent_version text not null check (consent_version = 'wallet-auto-topup-v1'),
  consented_at timestamptz not null default clock_timestamp(),
  provider_customer_id text check (provider_customer_id ~ '^cust_[A-Za-z0-9]+$'),
  provider_token_id text unique check (provider_token_id ~ '^token_[A-Za-z0-9]+$'),
  provider_registration_payment_id text unique check (provider_registration_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  provider_max_debit_paise bigint,
  provider_authorized_at timestamptz,
  provider_expires_at timestamptz,
  verified_at timestamptz,
  disabled_at timestamptz,
  disabled_by text,
  check ((disabled_at is null) = (disabled_by is null)),
  check (
    (verified_at is null and provider_customer_id is null and provider_token_id is null
       and provider_registration_payment_id is null and provider_max_debit_paise is null
       and provider_authorized_at is null and provider_expires_at is null)
    or
    (verified_at is not null and provider_customer_id is not null and provider_token_id is not null
       and provider_registration_payment_id is not null and provider_max_debit_paise is not null
       and provider_authorized_at is not null and provider_expires_at is not null
       and provider_max_debit_paise >= total_paise and verified_at >= provider_authorized_at
       and provider_expires_at > verified_at)
  )
);
create unique index ai_wallet_auto_topup_one_open_consent
  on public.ai_wallet_auto_topup_consents(brand_id, currency) where disabled_at is null;
alter table public.ai_wallet_auto_topup_consents enable row level security;
revoke all on public.ai_wallet_auto_topup_consents from public, anon, authenticated, service_role;
grant select on public.ai_wallet_auto_topup_consents to service_role;

-- Serialize consent/authorization/disable with subscription ownership and
-- billing lifecycle changes. The owner comes from the authenticated backend.
create function public.record_wallet_auto_topup_consent(
  p_id uuid, p_brand text, p_owner text, p_currency text, p_threshold bigint,
  p_net bigint, p_tax_policy text, p_tax_bps integer, p_total bigint,
  p_cycle_cap bigint, p_consent text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  existing public.ai_wallet_auto_topup_consents%rowtype;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  if p_id is null or p_currency is distinct from 'INR' or p_consent is distinct from 'wallet-auto-topup-v1'
     or p_threshold is null or p_threshold < 0 or p_net is null or p_net not between 10000 and 922337203685477
     or coalesce(p_tax_policy, '') !~ '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$'
     or p_tax_bps is null or p_tax_bps not between 0 and 10000
     or p_cycle_cap is null or p_cycle_cap <= 0 then
    raise exception 'wallet_auto_topup_invalid_consent';
  end if;
  if p_total is distinct from p_net + (p_net * p_tax_bps + 5000) / 10000 then
    raise exception 'wallet_auto_topup_consent_mismatch';
  end if;
  select * into existing from public.ai_wallet_auto_topup_consents where id = p_id;
  if found then
    if (existing.subscription_id, existing.brand_id, existing.owner_user_id, existing.currency,
        existing.threshold_paise, existing.net_paise, existing.tax_policy_version, existing.tax_basis_points,
        existing.cycle_cap_paise, existing.consent_version)
       is distinct from (subscription, p_brand, p_owner, p_currency,
        p_threshold, p_net, p_tax_policy, p_tax_bps, p_cycle_cap, p_consent) then
      raise exception 'wallet_auto_topup_consent_conflict';
    end if;
    return 'already_recorded';
  end if;
  if exists (select 1 from public.ai_wallet_auto_topup_consents
      where brand_id = p_brand and currency = p_currency and disabled_at is null) then
    raise exception 'wallet_auto_topup_consent_already_open';
  end if;
  insert into public.ai_wallet_auto_topup_consents
    (id, subscription_id, brand_id, owner_user_id, currency, threshold_paise, net_paise,
     tax_policy_version, tax_basis_points, cycle_cap_paise, consent_version)
    values (p_id, subscription, p_brand, p_owner, p_currency, p_threshold, p_net,
      p_tax_policy, p_tax_bps, p_cycle_cap, p_consent);
  return 'recorded';
end $$;

-- Invoke only after the provider adapter has verified the registration,
-- token status, customer, currency and independent mandate scope.
create function public.bind_verified_wallet_auto_topup_authorization(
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
      or coalesce(p_token, '') !~ '^token_[A-Za-z0-9]+$'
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

create function public.disable_wallet_auto_topup(p_id uuid, p_brand text, p_owner text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand;
  if consent.disabled_at is not null then return 'already_disabled'; end if;
  update public.ai_wallet_auto_topup_consents set disabled_at = clock_timestamp(), disabled_by = p_owner
    where id = p_id;
  return 'disabled';
end $$;

revoke all on function
  public.record_wallet_auto_topup_consent(uuid,text,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_verified_wallet_auto_topup_authorization(uuid,text,text,text,text,text,text,bigint,timestamptz,timestamptz),
  public.disable_wallet_auto_topup(uuid,text,text)
from public, anon, authenticated;
grant execute on function
  public.record_wallet_auto_topup_consent(uuid,text,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_verified_wallet_auto_topup_authorization(uuid,text,text,text,text,text,text,bigint,timestamptz,timestamptz),
  public.disable_wallet_auto_topup(uuid,text,text)
to service_role;
