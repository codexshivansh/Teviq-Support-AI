alter table public.workspace_member_email_outbox
  add column delivery_recipient text check (
    delivery_recipient ~ '^(delivered|bounced|complained)([+][a-z0-9-]{1,40})?@resend[.]dev$'
  );

alter table public.workspace_member_email_delivery_events
  add column outbox_event_id uuid references public.workspace_member_email_outbox(event_id) on delete cascade;
create index workspace_member_email_delivery_outbox_idx
  on public.workspace_member_email_delivery_events(outbox_event_id) where outbox_event_id is not null;

-- Freeze the exact Resend simulator destination before submitting the send.
create function public.bind_workspace_member_email_recipient(
  p_brand text,p_user text,p_id uuid,p_lease uuid,p_email text
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.workspace_member_email_outbox
  set delivery_recipient = p_email
  where event_id=p_id and brand_id=p_brand and brand_id<>'teviq' and recipient_user_id=p_user
    and state='queued' and lease=p_lease and lease_until > clock_timestamp()
    and p_email ~ '^(delivered|bounced|complained)([+][a-z0-9-]{1,40})?@resend[.]dev$'
    and (delivery_recipient is null or delivery_recipient=p_email);
  return found;
end;
$$;

create function public.record_tagged_workspace_member_email_delivery(
  p_outbox_event uuid,p_recipient text,p_webhook_id text,p_email_id uuid,p_type text,p_occurred_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.workspace_member_email_delivery_events%rowtype;
begin
  -- A callback can precede provider acceptance recording, but it must match
  -- the outbox ID and the recipient already bound by the sending worker.
  insert into public.workspace_member_email_delivery_events
    (webhook_id,provider_email_id,event_type,occurred_at,outbox_event_id)
  select p_webhook_id,p_email_id,p_type,p_occurred_at,outbox.event_id
  from public.workspace_member_email_outbox outbox
  where outbox.event_id=p_outbox_event and outbox.delivery_recipient=p_recipient
    and (outbox.provider_id is null or outbox.provider_id=p_email_id)
  on conflict (webhook_id) do nothing;
  if found then return 'recorded'; end if;

  select * into existing from public.workspace_member_email_delivery_events where webhook_id=p_webhook_id for update;
  if not found then return 'ignored'; end if;
  if (existing.provider_email_id,existing.event_type,existing.occurred_at)
      is distinct from (p_email_id,p_type,p_occurred_at)
    or (existing.outbox_event_id is not null and existing.outbox_event_id<>p_outbox_event)
    or not exists (
      select 1 from public.workspace_member_email_outbox
      where event_id=p_outbox_event and delivery_recipient=p_recipient
    ) then return 'conflict'; end if;
  -- The previous webhook handler may have recorded this exact callback
  -- before all instances were serving the tagged receiver.
  if existing.outbox_event_id is null then
    update public.workspace_member_email_delivery_events
      set outbox_event_id=p_outbox_event where webhook_id=p_webhook_id;
  end if;
  return 'replayed';
end;
$$;

create or replace function public.workspace_member_email_delivery_review(p_brand text,p_event uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'eventId', outbox.event_id, 'state', outbox.state, 'attempts',outbox.attempts,
    'deliveryStatus', evidence.event_type, 'deliveryAt', evidence.occurred_at
  )
  from public.workspace_member_email_outbox outbox
  left join lateral (
    select event_type,occurred_at from public.workspace_member_email_delivery_events events
    where events.provider_email_id=outbox.provider_id and outbox.state='accepted'
      and events.outbox_event_id is not distinct from
        (case when outbox.delivery_recipient is not null then outbox.event_id end)
    order by (event_type='complained') desc,(event_type<>'delayed') desc,occurred_at desc,
      (event_type<>'delivered') desc,event_type
    limit 1
  ) evidence on true
  where outbox.brand_id=p_brand and outbox.event_id=p_event;
$$;

revoke all on function public.bind_workspace_member_email_recipient(text,text,uuid,uuid,text),
  public.record_tagged_workspace_member_email_delivery(uuid,text,text,uuid,text,timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.bind_workspace_member_email_recipient(text,text,uuid,uuid,text),
  public.record_tagged_workspace_member_email_delivery(uuid,text,text,uuid,text,timestamptz)
  to service_role;
