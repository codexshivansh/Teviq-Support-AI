-- Provider events may arrive before the sender records the accepted email ID.
create table public.workspace_member_email_delivery_events (
  webhook_id text primary key check (webhook_id ~ '^[A-Za-z0-9_-]{6,128}$'),
  provider_email_id uuid not null,
  event_type text not null check (event_type in ('delayed','delivered','bounced','complained','failed','suppressed')),
  occurred_at timestamptz not null check (isfinite(occurred_at)),
  recorded_at timestamptz not null default now()
);
create index workspace_member_email_delivery_id_idx
  on public.workspace_member_email_delivery_events(provider_email_id);
alter table public.workspace_member_email_delivery_events enable row level security;
revoke all on public.workspace_member_email_delivery_events from public, anon, authenticated, service_role;

create function public.record_workspace_member_email_delivery_event(
  p_webhook_id text,p_email_id uuid,p_type text,p_occurred_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.workspace_member_email_delivery_events%rowtype;
begin
  insert into public.workspace_member_email_delivery_events(webhook_id,provider_email_id,event_type,occurred_at)
  values (p_webhook_id,p_email_id,p_type,p_occurred_at) on conflict (webhook_id) do nothing;
  if found then return 'recorded'; end if;

  select * into existing from public.workspace_member_email_delivery_events where webhook_id=p_webhook_id;
  if (existing.provider_email_id,existing.event_type,existing.occurred_at)
      is distinct from (p_email_id,p_type,p_occurred_at) then return 'conflict'; end if;
  return 'replayed';
end;
$$;

create function public.workspace_member_email_delivery_review(p_brand text,p_event uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'eventId', outbox.event_id, 'state', outbox.state, 'attempts',outbox.attempts,
    'deliveryStatus', evidence.event_type, 'deliveryAt', evidence.occurred_at
  )
  from public.workspace_member_email_outbox outbox
  left join lateral (
    select event_type,occurred_at from public.workspace_member_email_delivery_events events
    where events.provider_email_id=outbox.provider_id and outbox.state='accepted'
    order by (event_type='complained') desc,(event_type<>'delayed') desc,occurred_at desc,
      (event_type<>'delivered') desc,event_type
    limit 1
  ) evidence on true
  where outbox.brand_id=p_brand and outbox.event_id=p_event;
$$;

revoke all on function public.record_workspace_member_email_delivery_event(text,uuid,text,timestamptz),
  public.workspace_member_email_delivery_review(text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.record_workspace_member_email_delivery_event(text,uuid,text,timestamptz),
  public.workspace_member_email_delivery_review(text,uuid) to service_role;
