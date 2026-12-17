alter table public.ai_wallet_auto_topup_reservations
  add column notice_create_claimed_at timestamptz,
  add column notice_payment_after bigint,
  add column provider_notice_id text unique,
  add column notice_delivered_at bigint,
  add column notice_verified_at timestamptz,
  add constraint auto_topup_notice_claim_consistent check (
    (notice_create_claimed_at is null and notice_payment_after is null)
    or (notice_create_claimed_at is not null and notice_create_claimed_at >= reserved_at
      and notice_payment_after is not null
      and notice_payment_after = floor(extract(epoch from notice_create_claimed_at)) + 90000)
  ),
  add constraint auto_topup_notice_identity_consistent check (
    provider_notice_id is null or (provider_notice_id ~ '^notification_[A-Za-z0-9]+$'
      and provider_order_id is not null and notice_create_claimed_at is not null)
  ),
  add constraint auto_topup_notice_delivery_consistent check (
    (notice_delivered_at is null or (provider_notice_id is not null
      and notice_delivered_at >= floor(extract(epoch from notice_create_claimed_at))))
    and (notice_verified_at is null or (notice_delivered_at is not null
      and notice_delivered_at <= floor(extract(epoch from notice_verified_at))))
  );

create function public.wallet_auto_topup_review_open(p_brand text)
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.ai_wallet_auto_topup_reservations
    where brand_id = p_brand and completed_at is not null
      and financial_review_at is not null and financial_resolved_at is null)
    or exists (select 1 from public.ai_wallet_recharges
      where brand_id = p_brand and (status = 'review' or (status = 'paid' and review_required)))
$$;
revoke all on function public.wallet_auto_topup_review_open(text) from public, anon, authenticated, service_role;

-- The irreversible claim allows one decoupled order creation. After a crash,
-- callers must look up the exact receipt instead of submitting another POST.
create function public.claim_wallet_auto_topup_notice(
  p_id uuid, p_brand text, p_customer text, p_token text
) returns table(status text, payment_after bigint)
language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  capacity record;
  action_at timestamptz;
  earliest bigint;
begin
  select * into strict subscription from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;

  if reservation.released_at is not null or reservation.completed_at is not null
    or reservation.dispatch_claimed_at is not null then
    return query select 'closed'::text, null::bigint; return;
  end if;
  if reservation.notice_create_claimed_at is not null then
    return query select 'reconciliation_required'::text, reservation.notice_payment_after; return;
  end if;
  if reservation.provider_order_id is not null then
    return query select 'order_already_bound'::text, null::bigint; return;
  end if;

  select * into consent from public.ai_wallet_auto_topup_consents
    where id = reservation.consent_id and brand_id = p_brand and subscription_id = subscription.id
      and owner_user_id = subscription.owner_user_id and currency = reservation.currency
      and disabled_at is null and verified_at is not null;
  if not found or p_customer is distinct from consent.provider_customer_id
    or p_token is distinct from consent.provider_token_id then
    return query select 'authorization_required'::text, null::bigint; return;
  end if;

  select * into strict account from public.ai_credit_accounts where brand_id = p_brand for update;
  action_at := clock_timestamp();
  earliest := floor(extract(epoch from action_at)) + 90000;
  if consent.provider_expires_at <= to_timestamp(earliest) then
    return query select 'authorization_required'::text, null::bigint; return;
  end if;
  if subscription.review_required or subscription.renewal_charge_review_required
    or subscription.subscription_refund_review_required or subscription.currency is distinct from reservation.currency
    or subscription.paid_until is null or subscription.paid_until <= to_timestamp(earliest)
    or not exists (
      select 1 from public.ai_usage_cycles c join public.billing_subscription_payments p
        on p.payment_id = c.source_payment_id and p.subscription_id = c.subscription_id
        and p.period_start = c.period_start and p.period_end = c.period_end
      where c.id = reservation.cycle_id and c.brand_id = p_brand and c.subscription_id = subscription.id
        and c.cycle_kind = 'paid' and c.period_start <= action_at and c.period_end = subscription.paid_until
    ) then
    return query select 'paid_cycle_required'::text, null::bigint; return;
  end if;
  if account.available_subpaise::numeric + account.reserved_subpaise > consent.threshold_paise::numeric * 10000 then
    return query select 'threshold_not_reached'::text, null::bigint; return;
  end if;
  if public.wallet_auto_topup_review_open(p_brand) then
    return query select 'wallet_review_hold'::text, null::bigint; return;
  end if;
  select * into capacity from public.wallet_spending_capacity(p_brand, reservation.cycle_id);
  if capacity.daily_remaining = 0 or capacity.cycle_remaining = 0 then
    return query select 'spending_cap_reached'::text, null::bigint; return;
  end if;

  update public.ai_wallet_auto_topup_reservations
    set notice_create_claimed_at = action_at, notice_payment_after = earliest where id = p_id;
  return query select 'claimed'::text, earliest;
end $$;

-- Evidence comes from a provider GET, even when the create POST appeared to succeed.
-- Keep delivery evidence immutable. A current GET without delivery cannot refresh the dispatch fence.
create function public.record_wallet_auto_topup_notice(
  p_id uuid, p_brand text, p_order text, p_receipt text, p_total bigint, p_currency text,
  p_notice text, p_token text, p_payment_after bigint, p_delivered_at bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  observed_at timestamptz;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;
  if reservation.completed_at is not null or reservation.dispatch_claimed_at is not null then return 'closed'; end if;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = reservation.consent_id and brand_id = p_brand;

  observed_at := clock_timestamp();
  if reservation.notice_create_claimed_at is null
    or p_order is null or p_order !~ '^order_[A-Za-z0-9]+$'
    or p_notice is null or p_notice !~ '^notification_[A-Za-z0-9]+$'
    or p_receipt is distinct from ('wa_' || replace(p_id::text, '-', ''))
    or p_total is distinct from reservation.total_paise or p_currency is distinct from reservation.currency
    or p_token is null or p_token is distinct from consent.provider_token_id
    or p_payment_after is distinct from reservation.notice_payment_after
    or (p_delivered_at is not null and
      (p_delivered_at < floor(extract(epoch from reservation.notice_create_claimed_at))
       or p_delivered_at > floor(extract(epoch from observed_at))))
    or exists (select 1 from public.ai_wallet_recharges where provider_order_id = p_order) then
    raise exception 'wallet_auto_topup_notice_evidence_mismatch';
  end if;
  if (reservation.provider_order_id is not null and reservation.provider_order_id is distinct from p_order)
    or (reservation.provider_notice_id is not null and reservation.provider_notice_id is distinct from p_notice)
    or (reservation.notice_delivered_at is not null and p_delivered_at is not null
      and reservation.notice_delivered_at is distinct from p_delivered_at) then
    raise exception 'wallet_auto_topup_notice_evidence_conflict';
  end if;

  -- A consent disabled while the provider call was in flight still gets an audit trail.
  update public.ai_wallet_auto_topup_reservations
    set provider_order_id = p_order,
        provider_order_bound_at = coalesce(provider_order_bound_at, observed_at),
        provider_notice_id = p_notice,
        notice_delivered_at = coalesce(notice_delivered_at, p_delivered_at),
        notice_verified_at = case when p_delivered_at is not null then observed_at else null end
    where id = p_id;
  if reservation.released_at is not null then return 'closed'; end if;
  if p_delivered_at is null then return 'delivery_pending'; end if;
  return 'delivered';
end $$;

create or replace function public.claim_wallet_auto_topup_dispatch(
  p_id uuid, p_brand text, p_order text, p_customer text, p_token text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  capacity record;
  action_at timestamptz;
begin
  select * into strict subscription from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;
  if reservation.released_at is not null or reservation.completed_at is not null then return 'closed'; end if;
  if reservation.dispatch_claimed_at is not null then return 'reconciliation_required'; end if;
  if p_order is null or p_order is distinct from reservation.provider_order_id then return 'order_required'; end if;

  select * into consent from public.ai_wallet_auto_topup_consents
    where id = reservation.consent_id and brand_id = p_brand and subscription_id = subscription.id
    and owner_user_id = subscription.owner_user_id and currency = reservation.currency
    and disabled_at is null and verified_at is not null;
  if not found or p_customer is distinct from consent.provider_customer_id
    or p_token is distinct from consent.provider_token_id then return 'authorization_required'; end if;

  select * into strict account from public.ai_credit_accounts where brand_id = p_brand for update;
  action_at := clock_timestamp();
  if consent.provider_expires_at <= action_at then return 'authorization_required'; end if;
  if subscription.review_required or subscription.renewal_charge_review_required
    or subscription.subscription_refund_review_required or subscription.currency is distinct from reservation.currency
    or subscription.paid_until is null or subscription.paid_until <= action_at
    or not exists (
      select 1 from public.ai_usage_cycles c join public.billing_subscription_payments p
        on p.payment_id = c.source_payment_id and p.subscription_id = c.subscription_id
        and p.period_start = c.period_start and p.period_end = c.period_end
      where c.id = reservation.cycle_id and c.brand_id = p_brand and c.subscription_id = subscription.id
        and c.cycle_kind = 'paid' and c.period_start <= action_at and c.period_end = subscription.paid_until
    ) then return 'paid_cycle_required'; end if;
  if account.available_subpaise::numeric + account.reserved_subpaise > consent.threshold_paise::numeric * 10000 then
    return 'threshold_not_reached';
  end if;
  select * into capacity from public.wallet_spending_capacity(p_brand, reservation.cycle_id);
  if capacity.daily_remaining = 0 or capacity.cycle_remaining = 0 then return 'spending_cap_reached'; end if;

  if public.wallet_auto_topup_review_open(p_brand) then raise exception 'wallet_review_hold'; end if;
  if reservation.provider_notice_id is null or reservation.notice_delivered_at is null then
    return 'notice_required';
  end if;
  if floor(extract(epoch from action_at)) <
    greatest(reservation.notice_payment_after, reservation.notice_delivered_at + 86400) then
    return 'notice_waiting';
  end if;
  if reservation.notice_verified_at is null or reservation.notice_verified_at < action_at - interval '30 seconds' then
    return 'notice_read_required';
  end if;

  update public.ai_wallet_auto_topup_reservations set dispatch_claimed_at = action_at where id = p_id;
  return 'claimed';
end $$;

revoke all on function public.claim_wallet_auto_topup_notice(uuid,text,text,text),
  public.record_wallet_auto_topup_notice(uuid,text,text,text,bigint,text,text,text,bigint,bigint)
  from public, anon, authenticated;
grant execute on function public.claim_wallet_auto_topup_notice(uuid,text,text,text),
  public.record_wallet_auto_topup_notice(uuid,text,text,text,bigint,text,text,text,bigint,bigint)
  to service_role;

-- Legacy standalone order binding is unnecessary once notice terms are mandatory.
revoke execute on function public.bind_wallet_auto_topup_order(uuid,text,text,text,bigint,text) from service_role;
