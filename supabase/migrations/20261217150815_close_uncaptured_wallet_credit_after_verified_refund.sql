alter table public.ai_wallet_auto_topup_reservations
  add column uncredited_refund_payment_id text unique,
  drop constraint auto_topup_financial_resolution_consistent;

-- Replace the original unnamed rule that only pre-dispatch reservations can release.
do $$
declare release_constraint name;
begin
  select conname into strict release_constraint from pg_constraint
    where conrelid = 'public.ai_wallet_auto_topup_reservations'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%released_at IS NULL%'
      and pg_get_constraintdef(oid) like '%dispatch_claimed_at IS NULL%';
  execute format('alter table public.ai_wallet_auto_topup_reservations drop constraint %I', release_constraint);
end $$;

alter table public.ai_wallet_auto_topup_reservations
  add constraint auto_topup_release_consistent check (
    released_at is null or (released_at >= reserved_at and
      (dispatch_claimed_at is null or uncredited_refund_payment_id is not null))
  ),
  add constraint auto_topup_uncredited_refund_consistent check (
    uncredited_refund_payment_id is null or (
      uncredited_refund_payment_id ~ '^pay_[A-Za-z0-9]+$' and dispatch_claimed_at is not null
      and released_at is not null and released_at >= dispatch_claimed_at and completed_at is null
      and financial_review_at is not null and pre_dispatch_release_reason is null
    )
  ),
  add constraint auto_topup_financial_resolution_consistent check (
    financial_resolved_at is null or (financial_review_at is not null
      and (completed_at is not null or uncredited_refund_payment_id is not null)
      and financial_resolved_at >= financial_review_at)
  );

-- A captured payment counts toward the gross cycle cap even after refund.
-- Keep it in the cap total without keeping an open recharge or minting credit.
drop index public.ai_wallet_auto_topup_reserved_cycle;
create index ai_wallet_auto_topup_reserved_cycle
  on public.ai_wallet_auto_topup_reservations(cycle_id)
  where released_at is null or uncredited_refund_payment_id is not null;
create index ai_wallet_auto_topup_closed_refunds_by_brand
  on public.ai_wallet_auto_topup_reservations(brand_id, released_at desc)
  where uncredited_refund_payment_id is not null and financial_resolved_at is not null;

create function public.close_verified_uncredited_wallet_auto_topup_refund(
  p_id uuid, p_brand text, p_order text, p_payment text, p_total bigint, p_currency text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_auto_topup_reservations%rowtype;
  refund_total numeric;
  closed_at timestamptz;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict r from public.ai_wallet_auto_topup_reservations where id = p_id and brand_id = p_brand for update;
  if r.dispatch_claimed_at is null or p_order is null or p_order is distinct from r.provider_order_id
    or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$' or p_total is distinct from r.total_paise
    or p_currency is distinct from r.currency then raise exception 'wallet_auto_topup_uncredited_refund_mismatch'; end if;
  if r.uncredited_refund_payment_id is not null then
    if r.uncredited_refund_payment_id is distinct from p_payment then
      raise exception 'wallet_auto_topup_uncredited_refund_mismatch';
    end if;
    return 'already_closed';
  end if;
  if r.completed_at is not null then return 'credit_posted'; end if;
  if r.financial_review_reason is distinct from 'processed_refund' or r.released_at is not null
    or exists (select 1 from public.ai_credit_ledger where brand_id = p_brand and reference = 'auto-topup:' || p_id)
    or exists (select 1 from public.ai_wallet_auto_topup_adjustments where reservation_id = p_id
      and (kind = 'dispute' or provider_payment_id is distinct from p_payment or currency is distinct from p_currency))
    then return 'review_required'; end if;

  select coalesce(sum(amount_paise),0) into refund_total from public.ai_wallet_auto_topup_adjustments
    where reservation_id = p_id and kind = 'refund';
  if refund_total <> r.total_paise then return 'incomplete_processed_refunds'; end if;
  closed_at := clock_timestamp();
  update public.ai_wallet_auto_topup_reservations
    set released_at = closed_at, uncredited_refund_payment_id = p_payment, financial_resolved_at = closed_at,
      recovery_lease_id = null, recovery_lease_until = null
    where id = p_id;
  return 'closed';
end $$;

revoke all on function public.close_verified_uncredited_wallet_auto_topup_refund(uuid,text,text,text,bigint,text)
  from public, anon, authenticated;
grant execute on function public.close_verified_uncredited_wallet_auto_topup_refund(uuid,text,text,text,bigint,text)
  to service_role;

create or replace function public.reserve_wallet_auto_topup_budget(p_id uuid, p_brand text, p_consent uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  existing public.ai_wallet_auto_topup_reservations%rowtype;
  cycle uuid;
  capacity record;
  action_at timestamptz;
  reserved_total numeric;
begin
  if p_id is null or p_consent is null then raise exception 'wallet_auto_topup_invalid_reservation'; end if;
  select * into strict subscription from public.billing_subscriptions where brand_id = p_brand for update;
  select * into existing from public.ai_wallet_auto_topup_reservations where id = p_id;
  if found then
    if existing.brand_id is distinct from p_brand or existing.consent_id is distinct from p_consent then
      raise exception 'wallet_auto_topup_reservation_conflict';
    end if;
    if existing.released_at is not null or existing.completed_at is not null then return 'closed'; end if;
    return 'already_reserved';
  end if;

  select * into consent from public.ai_wallet_auto_topup_consents where id = p_consent
    and brand_id = p_brand and subscription_id = subscription.id and owner_user_id = subscription.owner_user_id
    and currency = subscription.currency and disabled_at is null and verified_at is not null;
  if not found then return 'authorization_required'; end if;
  if subscription.review_required or subscription.renewal_charge_review_required or subscription.subscription_refund_review_required
    or subscription.paid_until is null or subscription.paid_until <= clock_timestamp() then
    return 'paid_cycle_required';
  end if;
  if exists (select 1 from public.ai_wallet_auto_topup_reservations
      where brand_id = p_brand and released_at is null and completed_at is null)
    or exists (select 1 from public.ai_wallet_recharges where brand_id = p_brand
      and status in ('intent', 'order_created', 'review')) then
    return 'recharge_pending';
  end if;

  -- Lock order matches usage settlement and subscription reconciliation.
  insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
  select * into strict account from public.ai_credit_accounts where brand_id = p_brand for update;
  action_at := clock_timestamp();
  if consent.provider_expires_at <= action_at then return 'authorization_required'; end if;
  if subscription.paid_until <= action_at then return 'paid_cycle_required'; end if;
  select c.id into cycle from public.ai_usage_cycles c join public.billing_subscription_payments p
    on p.payment_id = c.source_payment_id and p.subscription_id = c.subscription_id
    and p.period_start = c.period_start and p.period_end = c.period_end
    where c.brand_id = p_brand and c.subscription_id = subscription.id and c.cycle_kind = 'paid'
    and c.period_start <= action_at and c.period_end = subscription.paid_until;
  if not found then return 'paid_cycle_required'; end if;

  -- Temporary AI credit holds must not trigger a debit by themselves.
  if account.available_subpaise::numeric + account.reserved_subpaise > consent.threshold_paise::numeric * 10000 then
    return 'threshold_not_reached';
  end if;
  select * into capacity from public.wallet_spending_capacity(p_brand, cycle);
  if capacity.daily_remaining = 0 or capacity.cycle_remaining = 0 then return 'spending_cap_reached'; end if;

  select coalesce(sum(total_paise),0) into reserved_total from public.ai_wallet_auto_topup_reservations
    where cycle_id = cycle and (released_at is null or uncredited_refund_payment_id is not null);
  if reserved_total + consent.total_paise > consent.cycle_cap_paise then return 'topup_cap_reached'; end if;

  insert into public.ai_wallet_auto_topup_reservations
    (id, brand_id, consent_id, cycle_id, currency, net_paise, tax_paise)
    values (p_id, p_brand, p_consent, cycle, consent.currency, consent.net_paise, consent.tax_paise);
  return 'reserved';
end $$;

create or replace function public.wallet_auto_topup_review_open(p_brand text)
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from public.ai_wallet_auto_topup_reservations
    where brand_id = p_brand and (completed_at is not null or uncredited_refund_payment_id is not null)
      and financial_review_at is not null and financial_resolved_at is null)
    or exists (select 1 from public.ai_wallet_recharges
      where brand_id = p_brand and (status = 'review' or (status = 'paid' and review_required)))
$$;
