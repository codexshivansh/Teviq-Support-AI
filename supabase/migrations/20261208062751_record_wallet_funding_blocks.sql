alter table public.ai_wallet_usage_alerts
  add column window_ends_at timestamptz,
  drop constraint ai_wallet_usage_alerts_check,
  add constraint ai_wallet_usage_alert_kind_check check (
    (kind = 'included_usage' and cycle_id is not null and window_ends_at is null
      and threshold_percent is not null and threshold_percent in (50, 80, 90, 95, 100))
    or (kind = 'low_prepaid' and cycle_id is null and window_ends_at is null and threshold_percent is null)
    or (kind = 'daily_spending_cap' and cycle_id is not null and window_ends_at is not null and threshold_percent is null)
    or (kind in ('cycle_spending_cap', 'insufficient_credit') and cycle_id is not null
      and window_ends_at is null and threshold_percent is null)
  );

create unique index ai_wallet_alerts_once_per_daily_window
  on public.ai_wallet_usage_alerts (brand_id, window_ends_at)
  where kind = 'daily_spending_cap';

create unique index ai_wallet_alerts_once_per_cycle_and_block
  on public.ai_wallet_usage_alerts (cycle_id, kind)
  where kind in ('cycle_spending_cap', 'insufficient_credit');

-- Return the exact cycle and business-day boundary used by the funding check.
-- Called under the existing service-only SECURITY DEFINER entry points.
create function public.reserve_wallet_usage_with_context(
  p_id uuid, p_brand text, p_channel text, p_model text, p_max_tokens integer, p_rate bigint,
  out outcome text, out alert_cycle uuid, out alert_window_end timestamptz
) returns record
language plpgsql set search_path = '' as $$
declare
  usage_cycle public.ai_usage_cycles%rowtype;
  account public.ai_credit_accounts%rowtype;
  included bigint;
  shortfall bigint;
  cost bigint;
  grace boolean;
  capacity record;
begin
  if p_max_tokens <= 0 or p_rate <= 0 or p_channel not in ('widget', 'whatsapp', 'instagram') then
    raise exception 'Invalid reservation';
  end if;
  grace := public.billing_grace_eligible(p_brand, p_channel);
  if not grace and not public.billing_channel_allowed(p_brand, p_channel) then
    outcome := 'channel_blocked';
    return;
  end if;

  insert into public.ai_credit_accounts (brand_id) values (p_brand) on conflict do nothing;
  select * into account from public.ai_credit_accounts where brand_id = p_brand for update;
  if exists (select 1 from public.ai_wallet_reservations where id = p_id) then
    outcome := 'duplicate';
    return;
  end if;

  if grace then
    select * into usage_cycle from public.ai_usage_cycles where brand_id = p_brand and cycle_kind = 'paid'
      and period_end = (select paid_until from public.billing_subscriptions where brand_id = p_brand)
      for update;
  else
    select * into usage_cycle from public.ai_usage_cycles
      where brand_id = p_brand and period_start <= now() and period_end > now() for update;
  end if;
  if not found then
    outcome := 'cycle_missing';
    return;
  end if;

  included := case when grace then 0 else
    least(p_max_tokens, usage_cycle.included_allowance - usage_cycle.included_used - usage_cycle.included_reserved) end;
  shortfall := p_max_tokens - included;
  if shortfall > 0 and not grace and not exists (
    select 1 from public.ai_trial_limits where brand_id = p_brand and enabled and access_mode = 'paid'
      and starts_at <= now() and ends_at > now()
  ) then
    outcome := 'included_limit';
    return;
  end if;

  cost := (shortfall * p_rate + 999999) / 1000000;
  if cost > 0 then
    select * into capacity from public.wallet_spending_capacity(p_brand, usage_cycle.id);
    if cost > capacity.daily_remaining then
      outcome := 'daily_spending_cap';
      alert_cycle := usage_cycle.id;
      alert_window_end := capacity.daily_reset_at;
      return;
    end if;
    if cost > capacity.cycle_remaining then
      outcome := 'cycle_spending_cap';
      alert_cycle := usage_cycle.id;
      return;
    end if;
  end if;
  if cost > account.available_subpaise then
    outcome := 'insufficient_credit';
    -- Temporary prepaid holds can reject a request without depleting principal.
    if cost > account.available_subpaise::numeric + account.reserved_subpaise then
      alert_cycle := usage_cycle.id;
    end if;
    return;
  end if;

  update public.ai_usage_cycles set included_reserved = included_reserved + included where id = usage_cycle.id;
  update public.ai_credit_accounts set available_subpaise = available_subpaise - cost,
    reserved_subpaise = reserved_subpaise + cost where brand_id = p_brand;
  insert into public.ai_wallet_reservations (id, brand_id, cycle_id, channel, model, max_tokens,
    included_reserved, credit_reserved_subpaise, rate_subpaise_per_million, grace_reservation)
  values (p_id, p_brand, usage_cycle.id, p_channel, p_model, p_max_tokens, included, cost, p_rate, grace);
  outcome := 'allowed';
end;
$$;

revoke all on function public.reserve_wallet_usage_with_context(uuid,text,text,text,integer,bigint)
  from public, anon, authenticated, service_role;

create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
  p_max_tokens integer,p_rate bigint)
returns text language sql security definer set search_path = '' as $$
  select outcome from public.reserve_wallet_usage_with_context(p_id, p_brand, p_channel, p_model, p_max_tokens, p_rate);
$$;

create or replace function public.reserve_funded_ai_usage(p_id uuid,p_brand text,p_channel text,
  p_model text,p_max_tokens integer,p_global_daily_max integer,p_rate bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  safety text;
  wallet record;
begin
  begin
    if public.billing_grace_eligible(p_brand, p_channel) then
      safety := public.reserve_ai_usage_for_grace(p_id, p_brand, p_channel, p_model,
        p_max_tokens, p_global_daily_max);
    else
      safety := public.reserve_ai_usage(p_id, p_brand, p_channel, p_model,
        p_max_tokens, p_global_daily_max);
    end if;
    if safety <> 'allowed' then return safety; end if;
    select * into wallet from public.reserve_wallet_usage_with_context(p_id, p_brand, p_channel,
      p_model, p_max_tokens, p_rate);
    if wallet.outcome in ('daily_spending_cap', 'cycle_spending_cap', 'insufficient_credit') then
      -- Roll back the daily safety reservation and any wallet changes without
      -- losing the typed denial and window observed inside the lock.
      raise exception using errcode = 'TW001', message = 'Wallet funding denied';
    elsif wallet.outcome <> 'allowed' then
      raise exception 'Funded AI reservation rejected: %', wallet.outcome using errcode = 'P0001';
    end if;
  exception when sqlstate 'TW001' then
    if wallet.alert_cycle is not null then
      insert into public.ai_wallet_usage_alerts (brand_id, cycle_id, kind, window_ends_at)
      values (p_brand, wallet.alert_cycle, wallet.outcome, wallet.alert_window_end)
      on conflict do nothing;
    end if;
    return wallet.outcome;
  end;
  return 'allowed';
end;
$$;

revoke all on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint),
  public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint) from public, anon, authenticated;
grant execute on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint),
  public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint) to service_role;
