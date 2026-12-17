-- Each reservation records the exact gross amount against the paid cycle.
-- Captures keep their budget allocation. Only an unsubmitted reservation can
-- release its budget here. Dispatched attempts need provider reconciliation.
create table public.ai_wallet_auto_topup_reservations (
  id uuid primary key,
  brand_id text not null references public.brands(id),
  consent_id uuid not null references public.ai_wallet_auto_topup_consents(id),
  cycle_id uuid not null references public.ai_usage_cycles(id),
  currency text not null check (currency = 'INR'),
  net_paise bigint not null check (net_paise >= 10000),
  tax_paise bigint not null check (tax_paise >= 0),
  total_paise bigint generated always as (net_paise + tax_paise) stored,
  reserved_at timestamptz not null default clock_timestamp(),
  dispatch_claimed_at timestamptz,
  completed_at timestamptz,
  released_at timestamptz,
  check (completed_at is null or (dispatch_claimed_at is not null and completed_at >= dispatch_claimed_at)),
  check (released_at is null or (dispatch_claimed_at is null and released_at >= reserved_at))
);
create unique index ai_wallet_auto_topup_one_pending_reservation
  on public.ai_wallet_auto_topup_reservations(brand_id)
  where released_at is null and completed_at is null;
create index ai_wallet_auto_topup_reserved_cycle
  on public.ai_wallet_auto_topup_reservations(cycle_id) where released_at is null;
alter table public.ai_wallet_auto_topup_reservations enable row level security;
revoke all on public.ai_wallet_auto_topup_reservations from public, anon, authenticated, service_role;
grant select on public.ai_wallet_auto_topup_reservations to service_role;

create function public.reserve_wallet_auto_topup_budget(p_id uuid, p_brand text, p_consent uuid)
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
    where cycle_id = cycle and released_at is null;
  if reserved_total + consent.total_paise > consent.cycle_cap_paise then return 'topup_cap_reached'; end if;

  insert into public.ai_wallet_auto_topup_reservations
    (id, brand_id, consent_id, cycle_id, currency, net_paise, tax_paise)
    values (p_id, p_brand, p_consent, cycle, consent.currency, consent.net_paise, consent.tax_paise);
  return 'reserved';
end $$;

create function public.release_unsubmitted_wallet_auto_topup_budget(p_id uuid, p_brand text)
returns text language plpgsql security definer set search_path = '' as $$
declare reservation public.ai_wallet_auto_topup_reservations%rowtype;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict reservation from public.ai_wallet_auto_topup_reservations where id = p_id and brand_id = p_brand for update;
  if reservation.released_at is not null then return 'already_released'; end if;
  if reservation.dispatch_claimed_at is not null then return 'reconciliation_required'; end if;
  update public.ai_wallet_auto_topup_reservations set released_at = clock_timestamp() where id = p_id;
  return 'released';
end $$;

create or replace function public.disable_wallet_auto_topup(p_id uuid, p_brand text, p_owner text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  action_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand;
  if consent.disabled_at is not null then return 'already_disabled'; end if;
  action_at := clock_timestamp();
  update public.ai_wallet_auto_topup_consents set disabled_at = action_at, disabled_by = p_owner where id = p_id;
  update public.ai_wallet_auto_topup_reservations set released_at = action_at
    where brand_id = p_brand and consent_id = p_id and released_at is null and dispatch_claimed_at is null;
  return 'disabled';
end $$;

-- Manual checkout and automatic reservations share the subscription lock.
-- A manual order cannot be created while an earlier automatic debit is open.
create function public.guard_manual_wallet_recharge_against_auto_topup()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions where brand_id = new.brand_id for update;
  if exists (select 1 from public.ai_wallet_auto_topup_reservations
      where brand_id = new.brand_id and released_at is null and completed_at is null) then
    raise exception 'pending_recharge_exists';
  end if;
  return new;
end $$;
create trigger guard_manual_wallet_recharge_against_auto_topup
  before insert on public.ai_wallet_recharges
  for each row execute function public.guard_manual_wallet_recharge_against_auto_topup();

revoke all on function public.guard_manual_wallet_recharge_against_auto_topup() from public, anon, authenticated, service_role;
revoke all on function public.reserve_wallet_auto_topup_budget(uuid,text,uuid),
  public.release_unsubmitted_wallet_auto_topup_budget(uuid,text) from public, anon, authenticated;
grant execute on function public.reserve_wallet_auto_topup_budget(uuid,text,uuid),
  public.release_unsubmitted_wallet_auto_topup_budget(uuid,text) to service_role;
