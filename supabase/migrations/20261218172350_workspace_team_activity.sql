-- The audit and invitation rows already have durable, unique event identities.
-- Recipient read state is independent of membership and survives revocation.
create table public.workspace_team_activity_reads (
  recipient_user_id text not null,
  event_id text not null,
  read_at timestamptz not null default now(),
  primary key (recipient_user_id, event_id)
);
alter table public.workspace_team_activity_reads enable row level security;
revoke all on public.workspace_team_activity_reads from public, anon, authenticated, service_role;

create index workspace_team_member_audit_recipient_idx
  on public.workspace_team_member_audit (member_user_id, occurred_at desc, id);
create index workspace_team_accepted_invitation_recipient_idx
  on public.workspace_team_invitations (accepted_user_id, accepted_at desc, id)
  where accepted_at is not null;

create function public.workspace_team_activity_events(p_user_id text)
returns table (
  event_id text, brand_id text, occurred_at timestamptz, kind text,
  role text, member_status text, permission text, allowed boolean
)
language sql stable security invoker set search_path = '' as $$
  select 'member:' || audit.id, audit.brand_id, audit.occurred_at,
    case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id = 'system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end,
    audit.new_role, audit.new_status, audit.permission, audit.new_permission_allowed
  from public.workspace_team_member_audit audit where audit.member_user_id = p_user_id
  union all
  select 'invitation:' || invite.id, invite.brand_id, invite.accepted_at, 'invitation_accepted',
    invite.role, 'active', null, null
  from public.workspace_team_invitations invite
  where invite.accepted_user_id = p_user_id and invite.accepted_at is not null;
$$;
revoke all on function public.workspace_team_activity_events(text)
  from public, anon, authenticated, service_role;

create function public.list_workspace_team_activity(p_user_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', event.event_id, 'workspaceName', brand.brand_name, 'occurredAt', event.occurred_at,
    'kind', event.kind, 'role', event.role, 'status', event.member_status,
    'permission', event.permission, 'allowed', event.allowed, 'read', receipt.read_at is not null
  ) order by event.occurred_at desc, event.event_id), '[]'::jsonb)
  from (
    select * from public.workspace_team_activity_events(p_user_id)
    order by occurred_at desc, event_id limit 50
  ) event
  join public.brands brand on brand.id = event.brand_id
  left join public.workspace_team_activity_reads receipt
    on receipt.event_id = event.event_id and receipt.recipient_user_id = p_user_id;
$$;
revoke all on function public.list_workspace_team_activity(text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_activity(text) to service_role;

create function public.mark_workspace_team_activity_read(p_user_id text, p_event_id text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not exists (
    select 1 from public.workspace_team_activity_events(p_user_id) where event_id = p_event_id
  ) then return false; end if;
  insert into public.workspace_team_activity_reads (recipient_user_id, event_id)
    values (p_user_id, p_event_id) on conflict do nothing;
  return true;
end;
$$;
revoke all on function public.mark_workspace_team_activity_read(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.mark_workspace_team_activity_read(text, text) to service_role;
