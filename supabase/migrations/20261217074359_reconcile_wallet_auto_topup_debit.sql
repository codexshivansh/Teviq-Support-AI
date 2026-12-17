alter table public.ai_wallet_auto_topup_reservations
  add column provider_order_id text unique,
  add column provider_order_bound_at timestamptz,
  add column provider_payment_id text unique,
  add constraint auto_topup_order_binding_consistent check (
    (provider_order_id is null and provider_order_bound_at is null)
    or (provider_order_id is not null and provider_order_id ~ '^order_[A-Za-z0-9]+$'
      and provider_order_bound_at is not null and provider_order_bound_at >= reserved_at)
  ),
  add constraint auto_topup_dispatch_requires_order check (
    dispatch_claimed_at is null or (provider_order_bound_at is not null and dispatch_claimed_at >= provider_order_bound_at)
  ),
  add constraint auto_topup_completion_requires_payment check (
    (completed_at is null and provider_payment_id is null)
    or (completed_at is not null and provider_payment_id is not null and provider_payment_id ~ '^pay_[A-Za-z0-9]+$')
  );

-- The service must have fetched this order from the provider. An order by
-- itself cannot claim a debit or fund the wallet.
create function public.bind_wallet_auto_topup_order(
  p_id uuid, p_brand text, p_order text, p_receipt text, p_total bigint, p_currency text
) returns text language plpgsql security definer set search_path = '' as $$
declare reservation public.ai_wallet_auto_topup_reservations%rowtype;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;
  if p_order is null or p_order !~ '^order_[A-Za-z0-9]+$'
    or p_receipt is distinct from ('wa_' || replace(p_id::text, '-', ''))
    or p_total is distinct from reservation.total_paise or p_currency is distinct from reservation.currency
    or exists (select 1 from public.ai_wallet_recharges where provider_order_id = p_order) then
    raise exception 'wallet_auto_topup_order_evidence_mismatch';
  end if;
  if reservation.provider_order_id is not null then
    if reservation.provider_order_id = p_order then return 'already_bound'; end if;
    raise exception 'wallet_auto_topup_order_conflict';
  end if;
  if reservation.released_at is not null then return 'closed'; end if;

  update public.ai_wallet_auto_topup_reservations
    set provider_order_id = p_order, provider_order_bound_at = clock_timestamp() where id = p_id;
  return 'bound';
end $$;

-- Only 'claimed' authorizes a single outbound attempt. A lost response after
-- claiming is ambiguous and requires provider reconciliation before any retry.
create function public.claim_wallet_auto_topup_dispatch(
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

  update public.ai_wallet_auto_topup_reservations set dispatch_claimed_at = action_at where id = p_id;
  return 'claimed';
end $$;

-- The caller must independently verify that the bound order's payment was
-- captured. A webhook payload or checkout redirect is insufficient evidence.
-- A capture remains a customer credit even if consent or paid access later ends.
create function public.post_verified_wallet_auto_topup_capture(
  p_id uuid, p_brand text, p_order text, p_payment text, p_total bigint, p_currency text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  result text;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;
  if reservation.dispatch_claimed_at is null or p_order is null
    or p_order is distinct from reservation.provider_order_id
    or p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]+$'
    or p_total is distinct from reservation.total_paise or p_currency is distinct from reservation.currency
    or exists (select 1 from public.ai_wallet_recharges where provider_payment_id = p_payment) then
    raise exception 'wallet_auto_topup_capture_evidence_mismatch';
  end if;
  if reservation.completed_at is not null then
    if reservation.provider_payment_id = p_payment then return 'already_posted'; end if;
    raise exception 'wallet_auto_topup_payment_conflict';
  end if;

  result := public.post_wallet_credit(gen_random_uuid(), p_brand, 'auto-topup:' || p_id, reservation.net_paise * 10000);
  if result is distinct from 'posted' then raise exception 'wallet_auto_topup_ledger_conflict'; end if;
  update public.ai_wallet_auto_topup_reservations
    set provider_payment_id = p_payment, completed_at = clock_timestamp() where id = p_id;
  return 'posted';
end $$;

revoke all on function public.bind_wallet_auto_topup_order(uuid,text,text,text,bigint,text),
  public.claim_wallet_auto_topup_dispatch(uuid,text,text,text,text),
  public.post_verified_wallet_auto_topup_capture(uuid,text,text,text,bigint,text)
  from public, anon, authenticated;
grant execute on function public.bind_wallet_auto_topup_order(uuid,text,text,text,bigint,text),
  public.claim_wallet_auto_topup_dispatch(uuid,text,text,text,text),
  public.post_verified_wallet_auto_topup_capture(uuid,text,text,text,bigint,text)
  to service_role;
