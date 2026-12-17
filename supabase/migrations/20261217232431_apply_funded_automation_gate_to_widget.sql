-- Apply the same service-only access decision and funding alerts to all automated channels.
create or replace function public.billing_automated_channel_access(p_brand text, p_channel text, p_minimum_subpaise bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  paid_cycle uuid;
  remaining record;
  account public.ai_credit_accounts%rowtype;
  outcome text;
  daily_reset timestamptz;
begin
  if coalesce(p_channel, '') not in ('widget', 'whatsapp', 'instagram')
    or p_minimum_subpaise <= 0
    or not exists (select 1 from public.brands where id = p_brand and is_active is distinct from false)
  then return 'channel_not_in_plan'; end if;
  if not public.billing_grace_eligible(p_brand, p_channel) then
    if exists (select 1 from public.billing_subscriptions where brand_id = p_brand and paid_until <= now())
      then return 'channel_not_in_plan'; end if;
    if public.billing_channel_allowed(p_brand, p_channel) then return 'allowed'; end if;
    return 'channel_not_in_plan';
  end if;
  if not exists (
    select 1 from public.ai_trial_limits where brand_id = p_brand and enabled and access_mode = 'paid'
  ) then return 'channel_not_in_plan'; end if;
  if p_minimum_subpaise is null then return 'allowed'; end if;

  select c.id into strict paid_cycle
    from public.billing_subscriptions s
    join public.ai_usage_cycles c on c.subscription_id = s.id and c.brand_id = s.brand_id
      and c.cycle_kind = 'paid' and c.period_end = s.paid_until
    where s.brand_id = p_brand;
  -- Cap edits and reservations use the same account lock. Holds count toward
  -- capacity, but a temporary hold alone is not an insufficient-credit alert.
  select * into account from public.ai_credit_accounts where brand_id = p_brand for update;
  select * into remaining from public.wallet_spending_capacity(p_brand, paid_cycle);
  if remaining.daily_remaining < p_minimum_subpaise then
    outcome := 'daily_spending_cap';
    daily_reset := remaining.daily_reset_at;
  elsif remaining.cycle_remaining < p_minimum_subpaise then
    outcome := 'cycle_spending_cap';
  elsif coalesce(account.available_subpaise, 0) < p_minimum_subpaise then
    if coalesce(account.available_subpaise::numeric + account.reserved_subpaise, 0) >= p_minimum_subpaise then
      return 'insufficient_credit';
    end if;
    outcome := 'insufficient_credit';
  else
    return 'allowed';
  end if;

  insert into public.ai_wallet_usage_alerts (brand_id, cycle_id, kind, window_ends_at)
  values (p_brand, paid_cycle, outcome, daily_reset) on conflict do nothing;
  return outcome;
end $$;
