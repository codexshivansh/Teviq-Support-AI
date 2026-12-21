-- Dormant postpaid journal. No existing funding route, provider or scheduler calls these routines.
-- Future admission must also enforce included/prepaid priority, combined spending
-- caps, provider consent conditions and the approved tax basis before invoking usage.
create table public.ai_postpaid_consents (
  id uuid primary key,
  brand_id text not null references public.brands(id),
  subscription_id uuid not null references public.billing_subscriptions(id),
  cycle_id uuid not null references public.ai_usage_cycles(id),
  owner_user_id text not null check (length(owner_user_id) between 1 and 200),
  currency text not null check (currency in ('INR', 'USD')),
  rate_version text not null check (rate_version ~ '^[a-z0-9][a-z0-9._-]{0,95}$'),
  rate_amount_minor bigint not null check (rate_amount_minor > 0),
  rate_token_quantity bigint not null check (rate_token_quantity > 0),
  cap_minor bigint not null check (cap_minor > 0),
  terms_version text not null check (terms_version ~ '^[a-z0-9][a-z0-9._-]{0,95}$'),
  consent_evidence_sha256 text not null unique check (consent_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  consented_at timestamptz not null check (isfinite(consented_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at > consented_at),
  authorization_evidence_sha256 text unique check (authorization_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  authorized_until timestamptz,
  verified_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  reserved_tokens bigint not null default 0 check (reserved_tokens >= 0),
  accrued_tokens bigint not null default 0 check (accrued_tokens >= 0),
  unique (brand_id, cycle_id),
  check ((revoked_at is null) = (revoked_by is null)),
  check (revoked_at is null or (isfinite(revoked_at) and revoked_at >= consented_at)),
  check ((authorization_evidence_sha256 is null and authorized_until is null and verified_at is null
      and reserved_tokens = 0 and accrued_tokens = 0)
    or (authorization_evidence_sha256 is not null and authorized_until is not null and verified_at is not null
      and verified_at >= consented_at and authorized_until > verified_at and authorized_until <= expires_at)),
  check (reserved_tokens::numeric + accrued_tokens <= 9223372036854775807),
  check ((reserved_tokens::numeric + accrued_tokens) * rate_amount_minor <= cap_minor::numeric * rate_token_quantity)
);

create index ai_postpaid_unresolved_consent on public.ai_postpaid_consents(brand_id)
  where reserved_tokens > 0 or accrued_tokens > 0;

create table public.ai_postpaid_reservations (
  id uuid primary key,
  consent_id uuid not null references public.ai_postpaid_consents(id),
  maximum_tokens bigint not null check (maximum_tokens > 0),
  reserved_at timestamptz not null check (isfinite(reserved_at)),
  actual_tokens bigint check (actual_tokens between 0 and maximum_tokens),
  outcome_evidence_sha256 text unique check (outcome_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  finalized_at timestamptz check (isfinite(finalized_at) and finalized_at >= reserved_at),
  check ((actual_tokens is null) = (finalized_at is null)),
  check ((outcome_evidence_sha256 is null) = (finalized_at is null))
);

create index ai_postpaid_reservations_consent on public.ai_postpaid_reservations(consent_id, reserved_at, id);

alter table public.ai_postpaid_consents enable row level security;
alter table public.ai_postpaid_reservations enable row level security;
revoke all on public.ai_postpaid_consents, public.ai_postpaid_reservations
  from public, anon, authenticated, service_role;

-- The transfer path locks subscription then brand. Use that same order and
-- retain the locks through the admission write. Expiry uses wall-clock time.
-- A future combined funding transaction must take these lifecycle locks before
-- locking its wallet account or usage cycle for other funding sources.
create function public.lock_postpaid_paid_cycle(p_brand text, p_cycle uuid, p_owner text, p_currency text)
returns uuid language plpgsql set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  access_limit public.ai_trial_limits%rowtype;
  cycle public.ai_usage_cycles%rowtype;
  observed_at timestamptz;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand for update;
  if not found then return null; end if;
  perform 1 from public.brands where id = p_brand and is_active is true for update;
  if not found or not exists (
    select from public.client_workspace_owners where brand_id = p_brand and owner_user_id = p_owner
  ) then return null; end if;

  select * into access_limit from public.ai_trial_limits where brand_id = p_brand for share;
  if not found then return null; end if;
  select * into cycle from public.ai_usage_cycles
  where id = p_cycle and brand_id = p_brand and subscription_id = subscription.id for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if subscription.currency is distinct from p_currency or subscription.provider_status <> 'active'
    or subscription.provider_subscription_id is null or subscription.review_required
    or subscription.renewal_charge_review_required or subscription.subscription_refund_review_required
    or subscription.cancel_requested_at is not null or subscription.cancelled_at is not null
    or not access_limit.enabled or access_limit.access_mode <> 'paid'
    or access_limit.starts_at is null or access_limit.starts_at > observed_at
    or access_limit.ends_at is distinct from cycle.period_end
    or cycle.cycle_kind <> 'paid' or cycle.period_start > observed_at or cycle.period_end <= observed_at
    or cycle.period_end is distinct from subscription.paid_until or not exists (
      select from public.billing_subscription_payments payment
      where payment.payment_id = cycle.source_payment_id and payment.subscription_id = subscription.id
        and payment.provider_subscription_id = subscription.provider_subscription_id
        and payment.amount_paise = subscription.amount_paise
        and payment.period_start = cycle.period_start and payment.period_end = cycle.period_end
        and payment.provider_paid_at > 'epoch'::timestamptz and payment.provider_paid_at <= observed_at
  ) then return null; end if;
  return subscription.id;
end;
$$;

create function public.record_postpaid_usage_consent(
  p_id uuid, p_brand text, p_actor text, p_cycle uuid, p_currency text, p_rate_version text,
  p_amount_minor bigint, p_token_quantity bigint, p_cap_minor bigint, p_terms_version text,
  p_consent_sha256 text, p_expires_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  existing public.ai_postpaid_consents%rowtype;
  observed_at timestamptz;
begin
  if p_id is null or p_actor is null or p_brand = 'teviq' then return 'unavailable'; end if;
  subscription := public.lock_postpaid_paid_cycle(p_brand, p_cycle, p_actor, p_currency);
  if subscription is null then return 'unavailable'; end if;
  select * into existing from public.ai_postpaid_consents where id = p_id;
  if found then
    if (existing.brand_id, existing.subscription_id, existing.cycle_id, existing.owner_user_id,
        existing.currency, existing.rate_version, existing.rate_amount_minor, existing.rate_token_quantity,
        existing.cap_minor, existing.terms_version, existing.consent_evidence_sha256, existing.expires_at)
      is distinct from (p_brand, subscription, p_cycle, p_actor, p_currency, p_rate_version,
        p_amount_minor, p_token_quantity, p_cap_minor, p_terms_version, p_consent_sha256, p_expires_at)
    then return 'conflict'; end if;
    return 'already_recorded';
  end if;

  observed_at := clock_timestamp();
  if p_expires_at is null or p_expires_at <= observed_at or p_expires_at > (
    select period_end from public.ai_usage_cycles where id = p_cycle
  ) then return 'unavailable'; end if;
  -- Earlier unsettled exposure must remain visible across cycles. No policy
  -- in this migration can net, transfer or write off that balance.
  if exists (select from public.ai_postpaid_consents
    where brand_id = p_brand and (cycle_id = p_cycle or reserved_tokens > 0 or accrued_tokens > 0)
  ) then return 'unavailable'; end if;
  insert into public.ai_postpaid_consents
    (id, brand_id, subscription_id, cycle_id, owner_user_id, currency, rate_version, rate_amount_minor,
      rate_token_quantity, cap_minor, terms_version, consent_evidence_sha256, consented_at, expires_at)
  values (p_id, p_brand, subscription, p_cycle, p_actor, p_currency, p_rate_version, p_amount_minor,
    p_token_quantity, p_cap_minor, p_terms_version, p_consent_sha256, observed_at, p_expires_at)
  on conflict do nothing;
  if not found then return 'conflict'; end if;
  if p_expires_at <= clock_timestamp() then raise exception 'postpaid_consent_deadline_passed'; end if;
  return 'recorded';
end;
$$;

-- Future caller must independently verify the authorized payer, cap and terms.
-- Store only a digest of the archived evidence, with no payment credential.
create function public.bind_postpaid_usage_authorization(
  p_id uuid, p_brand text, p_actor text, p_currency text, p_rate_version text, p_cap_minor bigint,
  p_evidence_sha256 text, p_authorized_until timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  consent public.ai_postpaid_consents%rowtype;
  observed_at timestamptz;
begin
  select * into consent from public.ai_postpaid_consents
  where id = p_id and brand_id = p_brand and owner_user_id = p_actor;
  if not found or public.lock_postpaid_paid_cycle(p_brand, consent.cycle_id, p_actor, p_currency)
    is distinct from consent.subscription_id then return 'unavailable'; end if;
  select * into strict consent from public.ai_postpaid_consents where id = p_id for update;
  if consent.revoked_at is not null then return 'unavailable'; end if;
  if (p_currency, p_rate_version, p_cap_minor)
    is distinct from (consent.currency, consent.rate_version, consent.cap_minor)
  then return 'conflict'; end if;
  if consent.verified_at is not null then
    if (consent.authorization_evidence_sha256, consent.authorized_until)
      is distinct from (p_evidence_sha256, p_authorized_until) then return 'conflict'; end if;
    return 'already_verified';
  end if;

  observed_at := clock_timestamp();
  if p_evidence_sha256 is null or p_evidence_sha256 !~ '^[a-f0-9]{64}$'
    or p_authorized_until is null or p_authorized_until <= observed_at or p_authorized_until > consent.expires_at
  then return 'unavailable'; end if;
  update public.ai_postpaid_consents
    set authorization_evidence_sha256 = p_evidence_sha256, verified_at = observed_at, authorized_until = p_authorized_until
    where id = p_id;
  if p_authorized_until <= clock_timestamp() then raise exception 'postpaid_authorization_deadline_passed'; end if;
  return 'verified';
end;
$$;

create function public.reserve_postpaid_usage(
  p_id uuid, p_brand text, p_consent uuid, p_currency text, p_rate_version text, p_maximum_tokens bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  consent public.ai_postpaid_consents%rowtype;
  reservation public.ai_postpaid_reservations%rowtype;
  current_subscription uuid;
  observed_at timestamptz;
  projected_tokens numeric;
begin
  if p_id is null or p_maximum_tokens is null or p_maximum_tokens <= 0 then return 'unavailable'; end if;
  select * into consent from public.ai_postpaid_consents where id = p_consent and brand_id = p_brand;
  if not found then return 'unavailable'; end if;
  current_subscription := public.lock_postpaid_paid_cycle(p_brand, consent.cycle_id, consent.owner_user_id, p_currency);
  select * into strict consent from public.ai_postpaid_consents where id = p_consent for update;
  if (p_currency, p_rate_version) is distinct from (consent.currency, consent.rate_version) then return 'conflict'; end if;
  select * into reservation from public.ai_postpaid_reservations where id = p_id;
  if found then
    if (reservation.consent_id, reservation.maximum_tokens) is distinct from (p_consent, p_maximum_tokens)
    then return 'conflict'; end if;
    -- Neither replay outcome permits another invocation of the provider.
    if reservation.finalized_at is null then return 'already_reserved'; end if;
    return 'already_finalized';
  end if;

  observed_at := clock_timestamp();
  if current_subscription is distinct from consent.subscription_id or consent.revoked_at is not null
    or consent.verified_at is null or consent.authorized_until <= observed_at then return 'unavailable'; end if;
  projected_tokens := consent.reserved_tokens::numeric + consent.accrued_tokens + p_maximum_tokens;
  if projected_tokens > 9223372036854775807
    or projected_tokens * consent.rate_amount_minor > consent.cap_minor::numeric * consent.rate_token_quantity
  then return 'cap_exceeded'; end if;

  insert into public.ai_postpaid_reservations (id, consent_id, maximum_tokens, reserved_at)
  values (p_id, p_consent, p_maximum_tokens, observed_at) on conflict (id) do nothing;
  if not found then return 'conflict'; end if;
  update public.ai_postpaid_consents set reserved_tokens = reserved_tokens + p_maximum_tokens where id = p_consent;
  if consent.authorized_until <= clock_timestamp() then raise exception 'postpaid_reservation_deadline_passed'; end if;
  return 'reserved';
end;
$$;

-- Only evidence-backed terminal results can release capacity. Zero denotes a
-- verified non-billable result. An ambiguous outcome remains reserved.
create function public.finalize_postpaid_usage(
  p_id uuid, p_brand text, p_consent uuid, p_actual_tokens bigint, p_outcome_sha256 text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  reservation public.ai_postpaid_reservations%rowtype;
begin
  if p_actual_tokens is null or p_actual_tokens < 0
    or p_outcome_sha256 is null or p_outcome_sha256 !~ '^[a-f0-9]{64}$' then return 'unavailable'; end if;
  perform 1 from public.ai_postpaid_consents where id = p_consent and brand_id = p_brand for update;
  if not found then return 'unavailable'; end if;
  select * into reservation from public.ai_postpaid_reservations where id = p_id and consent_id = p_consent;
  if not found then return 'unavailable'; end if;
  if reservation.finalized_at is not null then
    if (p_actual_tokens, p_outcome_sha256) is not distinct from (reservation.actual_tokens, reservation.outcome_evidence_sha256)
    then return 'already_finalized'; end if;
    return 'conflict';
  end if;
  if p_actual_tokens > reservation.maximum_tokens then return 'conflict'; end if;
  update public.ai_postpaid_reservations
    set actual_tokens = p_actual_tokens, outcome_evidence_sha256 = p_outcome_sha256, finalized_at = clock_timestamp()
    where id = p_id;
  update public.ai_postpaid_consents
    set reserved_tokens = reserved_tokens - reservation.maximum_tokens, accrued_tokens = accrued_tokens + p_actual_tokens
    where id = p_consent;
  if p_actual_tokens = 0 then return 'released'; end if;
  return 'settled';
end;
$$;

create function public.revoke_postpaid_usage_consent(p_id uuid, p_brand text, p_actor text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  consent public.ai_postpaid_consents%rowtype;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  perform 1 from public.brands where id = p_brand for update;
  if not found or not exists (
    select from public.client_workspace_owners where brand_id = p_brand and owner_user_id = p_actor
  ) then return 'unavailable'; end if;
  select * into consent from public.ai_postpaid_consents where id = p_id and brand_id = p_brand for update;
  if not found then return 'unavailable'; end if;
  if consent.revoked_at is not null then return 'already_revoked'; end if;
  update public.ai_postpaid_consents set revoked_at = clock_timestamp(), revoked_by = p_actor where id = p_id;
  return 'revoked';
end;
$$;

revoke all on function public.lock_postpaid_paid_cycle(text,uuid,text,text)
  from public, anon, authenticated, service_role;
revoke all on function public.record_postpaid_usage_consent(uuid,text,text,uuid,text,text,bigint,bigint,bigint,text,text,timestamptz),
  public.bind_postpaid_usage_authorization(uuid,text,text,text,text,bigint,text,timestamptz),
  public.reserve_postpaid_usage(uuid,text,uuid,text,text,bigint),
  public.finalize_postpaid_usage(uuid,text,uuid,bigint,text), public.revoke_postpaid_usage_consent(uuid,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_postpaid_usage_consent(uuid,text,text,uuid,text,text,bigint,bigint,bigint,text,text,timestamptz),
  public.bind_postpaid_usage_authorization(uuid,text,text,text,text,bigint,text,timestamptz),
  public.reserve_postpaid_usage(uuid,text,uuid,text,text,bigint),
  public.finalize_postpaid_usage(uuid,text,uuid,bigint,text), public.revoke_postpaid_usage_consent(uuid,text,text)
  to service_role;
