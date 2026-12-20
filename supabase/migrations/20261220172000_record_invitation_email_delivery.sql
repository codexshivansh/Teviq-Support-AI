create table public.invitation_email_delivery_events (
  webhook_id text primary key,
  invitation_kind text not null check (invitation_kind in ('workspace', 'platform')),
  provider_email_id uuid not null,
  recipient text not null,
  delivery_type text not null check (
    delivery_type in ('delayed', 'delivered', 'bounced', 'complained', 'failed', 'suppressed')
  ),
  occurred_at timestamptz not null
);

alter table public.invitation_email_delivery_events enable row level security;
revoke all on public.invitation_email_delivery_events from public, anon, authenticated, service_role;
create index invitation_email_delivery_by_message
  on public.invitation_email_delivery_events (invitation_kind, provider_email_id, recipient, occurred_at desc);
create unique index workspace_invitation_email_provider_idx
  on public.workspace_invitation_email_outbox (provider_id) where provider_id is not null;
create unique index platform_invitation_email_provider_idx
  on public.platform_invitation_email_outbox (provider_id) where provider_id is not null;

-- Retain only code-free accepted send metadata when an invitation ends.
create or replace function public.clear_workspace_invitation_email_outbox()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.workspace_invitation_email_outbox where invitation_id = new.id and state <> 'accepted';
  return new;
end;
$$;

create or replace function public.clear_platform_invitation_email_outbox()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.platform_invitation_email_outbox where invitation_id = new.id and state <> 'accepted';
  return new;
end;
$$;

create function public.record_invitation_email_delivery_event(
  p_webhook_id text, p_email_id uuid, p_type text, p_occurred_at timestamptz,
  p_kind text, p_recipient text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  saved public.invitation_email_delivery_events%rowtype;
begin
  if p_webhook_id is null or p_webhook_id !~ '^[A-Za-z0-9_-]{6,128}$'
    or p_email_id is null or p_kind is null or p_kind not in ('workspace', 'platform')
    or p_type is null or p_type not in ('delayed', 'delivered', 'bounced', 'complained', 'failed', 'suppressed')
    or p_recipient is null or p_recipient !~ '^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$'
    or p_occurred_at is null or not isfinite(p_occurred_at)
    or p_occurred_at > statement_timestamp() + interval '5 minutes' then return 'ignored'; end if;

  select * into saved from public.invitation_email_delivery_events where webhook_id = p_webhook_id;
  if not found then
    -- A signed outcome can arrive before the send response. Store it without
    -- binding it to an invitation until the accepted provider message ID is known.
    if not exists (
      select 1 from public.workspace_invitation_email_outbox outbox
      join public.workspace_team_invitations invite on invite.id = outbox.invitation_id
      where p_kind = 'workspace' and invite.email = p_recipient and invite.brand_id <> 'teviq'
        and p_occurred_at >= outbox.first_attempt_at - interval '1 minute'
        and (outbox.provider_id = p_email_id or (outbox.state = 'queued' and outbox.attempts > 0))
      union all
      select 1 from public.platform_invitation_email_outbox outbox
      join public.platform_team_invitations invite on invite.id = outbox.invitation_id
      where p_kind = 'platform' and invite.invitee_email = p_recipient
        and p_occurred_at >= outbox.first_attempt_at - interval '1 minute'
        and (outbox.provider_id = p_email_id or (outbox.state = 'queued' and outbox.attempts > 0))
    ) then return 'ignored'; end if;

    insert into public.invitation_email_delivery_events
      (webhook_id, invitation_kind, provider_email_id, recipient, delivery_type, occurred_at)
    values (p_webhook_id, p_kind, p_email_id, p_recipient, p_type, p_occurred_at)
    on conflict (webhook_id) do nothing;
    if found then return 'recorded'; end if;
    select * into saved from public.invitation_email_delivery_events where webhook_id = p_webhook_id;
  end if;
  if (saved.invitation_kind, saved.provider_email_id, saved.recipient, saved.delivery_type, saved.occurred_at)
    is not distinct from (p_kind, p_email_id, p_recipient, p_type, p_occurred_at) then return 'replayed'; end if;
  return 'conflict';
end;
$$;

create function public.invitation_email_delivery_review(p_kind text, p_brand text, p_event uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with send as (
    select outbox.invitation_id, outbox.state, outbox.attempts, outbox.provider_id, outbox.first_attempt_at,
           invite.email as recipient
    from public.workspace_invitation_email_outbox outbox
    join public.workspace_team_invitations invite on invite.id = outbox.invitation_id
    where p_kind = 'workspace' and invite.id = p_event and invite.brand_id = p_brand and p_brand <> 'teviq'
    union all
    select outbox.invitation_id, outbox.state, outbox.attempts, outbox.provider_id, outbox.first_attempt_at,
           invite.invitee_email
    from public.platform_invitation_email_outbox outbox
    join public.platform_team_invitations invite on invite.id = outbox.invitation_id
    where p_kind = 'platform' and invite.id = p_event and p_brand is null
  )
  select jsonb_build_object('eventId', send.invitation_id, 'state', send.state, 'attempts', send.attempts,
    'deliveryStatus', receipt.delivery_type, 'deliveryAt', receipt.occurred_at)
  from send left join lateral (
    select case when count(distinct latest.delivery_type) = 1 then min(latest.delivery_type) end as delivery_type,
           case when count(distinct latest.delivery_type) = 1 then max(latest.occurred_at) end as occurred_at
    from (
      select event.delivery_type, event.occurred_at
      from public.invitation_email_delivery_events event
      where event.invitation_kind = p_kind and event.provider_email_id = send.provider_id
        and event.recipient = send.recipient and event.occurred_at >= send.first_attempt_at - interval '1 minute'
      order by (event.delivery_type = 'delayed'), event.occurred_at desc
      fetch first 1 row with ties
    ) latest
  ) receipt on true;
$$;

revoke all on function public.record_invitation_email_delivery_event(text, uuid, text, timestamptz, text, text),
  public.invitation_email_delivery_review(text, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.record_invitation_email_delivery_event(text, uuid, text, timestamptz, text, text),
  public.invitation_email_delivery_review(text, text, uuid) to service_role;
