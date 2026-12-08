-- Record crossings in the same transaction as the underlying usage. These
-- events contain no recipient information and do not send notifications.
create table public.ai_wallet_usage_alerts (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id),
  cycle_id uuid references public.ai_usage_cycles(id),
  kind text not null,
  threshold_percent smallint,
  created_at timestamptz not null default statement_timestamp(),
  check (
    (kind = 'included_usage' and cycle_id is not null and threshold_percent is not null
      and threshold_percent in (50, 80, 90, 95, 100))
    or (kind = 'low_prepaid' and cycle_id is null and threshold_percent is null)
  ),
  unique (cycle_id, threshold_percent)
);

create index ai_wallet_usage_alerts_recent_idx
  on public.ai_wallet_usage_alerts (brand_id, created_at desc, threshold_percent desc nulls last, id desc);

alter table public.ai_wallet_usage_alerts enable row level security;
revoke all on public.ai_wallet_usage_alerts from public, anon, authenticated, service_role;

create function public.record_included_usage_alerts()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_wallet_usage_alerts (brand_id, cycle_id, kind, threshold_percent)
  select new.brand_id, new.id, 'included_usage', thresholds.percent
  from (values (50), (80), (90), (95), (100)) as thresholds(percent)
  where old.included_used::numeric * 100 < new.included_allowance::numeric * thresholds.percent
    and new.included_used::numeric * 100 >= new.included_allowance::numeric * thresholds.percent
  on conflict (cycle_id, threshold_percent) do nothing;
  return null;
end;
$$;

revoke all on function public.record_included_usage_alerts() from public, anon, authenticated, service_role;

create trigger record_included_usage_alerts
  after update of included_used on public.ai_usage_cycles
  for each row
  when (new.included_used > old.included_used and new.included_allowance > 0
    and new.period_start <= statement_timestamp() and new.period_end > statement_timestamp())
  execute function public.record_included_usage_alerts();

create function public.record_low_prepaid_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_wallet_usage_alerts (brand_id, kind)
  values (new.brand_id, 'low_prepaid');
  return null;
end;
$$;

revoke all on function public.record_low_prepaid_alert() from public, anon, authenticated, service_role;

-- The existing wallet is INR-only. ₹100 is 100,000,000 subpaise. Use
-- settled principal (available + reserved) so holds cannot fire or rearm it.
create trigger record_low_prepaid_alert
  after update of available_subpaise, reserved_subpaise on public.ai_credit_accounts
  for each row
  when (old.available_subpaise::numeric + old.reserved_subpaise >= 100000000
    and new.available_subpaise::numeric + new.reserved_subpaise < 100000000)
  execute function public.record_low_prepaid_alert();

create function public.recent_wallet_usage_alerts(p_brand text, p_owner text)
returns table (id uuid, kind text, threshold_percent smallint, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select alert.id, alert.kind, alert.threshold_percent, alert.created_at
  from public.ai_wallet_usage_alerts alert
  where alert.brand_id = p_brand
    and exists (
      select 1 from public.billing_subscriptions subscription
      where subscription.brand_id = p_brand and subscription.owner_user_id = p_owner
    )
  order by alert.created_at desc, alert.threshold_percent desc nulls last, alert.id desc
  limit 20;
$$;

revoke all on function public.recent_wallet_usage_alerts(text, text) from public, anon, authenticated;
grant execute on function public.recent_wallet_usage_alerts(text, text) to service_role;
