-- Delivery rechecks entitlement without charging a saved response again.
-- Starting work also checks minimum prepaid capacity. Inference still needs
-- the normal atomic reservation for its full request budget.
create function public.billing_automated_channel_access(p_brand text, p_channel text, p_minimum_subpaise bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  paid_cycle uuid;
  remaining record;
begin
  if coalesce(p_channel, '') not in ('whatsapp', 'instagram')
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
  select * into remaining from public.wallet_spending_capacity(p_brand, paid_cycle);
  if remaining.daily_remaining < p_minimum_subpaise then return 'daily_spending_cap'; end if;
  if remaining.cycle_remaining < p_minimum_subpaise then return 'cycle_spending_cap'; end if;
  if not exists (
    select 1 from public.ai_credit_accounts where brand_id = p_brand and available_subpaise >= p_minimum_subpaise
  ) then return 'insufficient_credit'; end if;
  return 'allowed';
end $$;

revoke all on function public.billing_automated_channel_access(text,text,bigint) from public, anon, authenticated;
grant execute on function public.billing_automated_channel_access(text,text,bigint) to service_role;
