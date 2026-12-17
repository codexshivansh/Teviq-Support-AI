-- Resend can deliver the webhook before the sender records its accepted email
-- ID. Keep signed evidence separately and join only on the exact provider ID.
create table public.ai_wallet_alert_delivery_events (
  webhook_id text primary key check (webhook_id ~ '^[A-Za-z0-9_-]{6,128}$'),
  provider_email_id uuid not null,
  event_type text not null check (event_type in (
    'delayed', 'delivered', 'bounced', 'complained', 'failed', 'suppressed'
  )),
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  recorded_at timestamptz not null default now()
);
create index ai_wallet_alert_delivery_events_email_idx on public.ai_wallet_alert_delivery_events (provider_email_id);
alter table public.ai_wallet_alert_delivery_events enable row level security;
revoke all on public.ai_wallet_alert_delivery_events from public, anon, authenticated, service_role;

create function public.record_wallet_alert_delivery_event(
  p_webhook_id text, p_email_id uuid, p_type text, p_occurred_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.ai_wallet_alert_delivery_events%rowtype;
begin
  insert into public.ai_wallet_alert_delivery_events(webhook_id,provider_email_id,event_type,occurred_at)
  values (p_webhook_id,p_email_id,p_type,p_occurred_at) on conflict (webhook_id) do nothing;
  if found then return 'recorded'; end if;

  select * into existing from public.ai_wallet_alert_delivery_events where webhook_id = p_webhook_id;
  if found and (existing.provider_email_id,existing.event_type,existing.occurred_at)
      is distinct from (p_email_id,p_type,p_occurred_at) then return 'conflict'; end if;
  return 'replayed';
end $$;

create function public.wallet_alert_delivery_review(p_brand text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with recent as (
    select a.id, a.kind, a.threshold_percent, a.created_at,
      j.provider_email_id,j.status,j.accepted_at,j.attempt_count,j.last_error
    from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails j on j.alert_id = a.id
    where j.brand_id = p_brand and a.brand_id = p_brand
    order by a.created_at desc,a.id limit 51
  ), visible as (
    select r.id,r.kind,r.threshold_percent,r.created_at,r.status,r.accepted_at,r.attempt_count,r.last_error,
      e.event_type as delivery_status,e.occurred_at as delivery_at
    from recent r
    left join lateral (
      select event_type,occurred_at from public.ai_wallet_alert_delivery_events
      where provider_email_id = r.provider_email_id and r.status = 'accepted'
      order by (event_type = 'complained') desc,(event_type <> 'delayed') desc,occurred_at desc,
        (event_type <> 'delivered') desc,event_type
      limit 1
    ) e on true
    order by r.created_at desc,r.id limit 50
  )
  select jsonb_build_object(
    'alerts', coalesce((select jsonb_agg(to_jsonb(visible) order by created_at desc,id) from visible),'[]'::jsonb),
    'truncated', (select count(*) > 50 from recent)
  );
$$;

revoke all on function public.record_wallet_alert_delivery_event(text,uuid,text,timestamptz),
  public.wallet_alert_delivery_review(text) from public, anon, authenticated;
grant execute on function public.record_wallet_alert_delivery_event(text,uuid,text,timestamptz),
  public.wallet_alert_delivery_review(text) to service_role;
