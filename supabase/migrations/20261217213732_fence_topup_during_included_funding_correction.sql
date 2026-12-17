-- A settled charge can still move to included usage when an overlapping hold
-- releases tokens. At an automatic debit boundary, defer when that correction
-- could put the balance above the customer's threshold. Usage caps continue
-- to count the actual net debit and the full outstanding prepaid holds.
create function public.wallet_auto_topup_threshold_status(
  p_brand text, p_principal numeric, p_threshold numeric
) returns text language plpgsql stable set search_path = '' as $$
declare
  potential_credit numeric;
begin
  if p_principal>p_threshold then return 'threshold_not_reached'; end if;
  with holds as (
    select cycle_id, min(funding_held_at) as first_hold, sum(included_reserved) as tokens
    from public.ai_wallet_reservations
    where brand_id=p_brand and status in ('reserved','unknown') and not grace_reservation
      and funding_held_at is not null and included_reserved>0
    group by cycle_id
  ), possible as (
    select h.cycle_id, least(sum(r.credit_spent_subpaise),
      h.tokens * ceil(max(r.rate_subpaise_per_million)::numeric / 1000000)) as credit
    from holds h join public.ai_wallet_reservations r on r.cycle_id=h.cycle_id and r.brand_id=p_brand
    where r.status='settled' and not r.grace_reservation and r.funding_held_at is not null
      and r.prepaid_tokens_used>0 and r.settled_at>=h.first_hold
    group by h.cycle_id,h.tokens
  )
  select coalesce(sum(credit),0) into potential_credit from possible;
  if p_principal+potential_credit>p_threshold then return 'funding_pending'; end if;
  return 'eligible';
end $$;
revoke all on function public.wallet_auto_topup_threshold_status(text,numeric,numeric)
  from public, anon, authenticated, service_role;

create or replace function public.reserve_wallet_auto_topup_budget(p_id uuid, p_brand text, p_consent uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  existing public.ai_wallet_auto_topup_reservations%rowtype;
  cycle uuid;
  capacity record;
  threshold_status text;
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
  threshold_status := public.wallet_auto_topup_threshold_status(p_brand,
    account.available_subpaise::numeric + account.reserved_subpaise, consent.threshold_paise::numeric * 10000);
  if threshold_status<>'eligible' then return threshold_status; end if;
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

create or replace function public.claim_wallet_auto_topup_notice(
  p_id uuid, p_brand text, p_customer text, p_token text
) returns table(status text, payment_after bigint)
language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  capacity record;
  threshold_status text;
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
  threshold_status := public.wallet_auto_topup_threshold_status(p_brand,
    account.available_subpaise::numeric + account.reserved_subpaise, consent.threshold_paise::numeric * 10000);
  if threshold_status<>'eligible' then
    return query select threshold_status, null::bigint; return;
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

create or replace function public.claim_wallet_auto_topup_dispatch(
  p_id uuid, p_brand text, p_order text, p_customer text, p_token text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  reservation public.ai_wallet_auto_topup_reservations%rowtype;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  account public.ai_credit_accounts%rowtype;
  capacity record;
  threshold_status text;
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
  threshold_status := public.wallet_auto_topup_threshold_status(p_brand,
    account.available_subpaise::numeric + account.reserved_subpaise, consent.threshold_paise::numeric * 10000);
  if threshold_status<>'eligible' then return threshold_status; end if;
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
