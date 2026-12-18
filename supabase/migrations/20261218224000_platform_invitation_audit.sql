create table public.platform_team_invitation_audit (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null references public.platform_team_invitations(id) on delete restrict,
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  action text not null check (action in (
    'platform.invitation.created','platform.invitation.replaced','platform.invitation.accepted','platform.invitation.revoked'
  )),
  occurred_at timestamptz not null,
  unique (invitation_id, action)
);
alter table public.platform_team_invitation_audit enable row level security;
revoke all on public.platform_team_invitation_audit from public, anon, authenticated, service_role;
create index platform_team_invitation_audit_page_idx
  on public.platform_team_invitation_audit (occurred_at desc, id desc);

create function public.write_platform_invitation_audit()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    insert into public.platform_team_invitation_audit (invitation_id, actor_user_id, action, occurred_at)
    values (new.id, new.invited_by, case when new.replaces_id is null
      then 'platform.invitation.created' else 'platform.invitation.replaced' end, new.created_at);
  elsif old.accepted_at is null and new.accepted_at is not null then
    insert into public.platform_team_invitation_audit (invitation_id, actor_user_id, action, occurred_at)
    values (new.id, new.accepted_by, 'platform.invitation.accepted', new.accepted_at);
  elsif old.revoked_at is null and new.revoked_at is not null then
    insert into public.platform_team_invitation_audit (invitation_id, actor_user_id, action, occurred_at)
    values (new.id, new.revoked_by, 'platform.invitation.revoked', new.revoked_at);
  end if;
  return new;
end;
$$;
revoke all on function public.write_platform_invitation_audit() from public, anon, authenticated, service_role;
create trigger write_platform_invitation_audit
after insert or update of accepted_at, revoked_at on public.platform_team_invitations
for each row execute function public.write_platform_invitation_audit();

insert into public.platform_team_invitation_audit (invitation_id, actor_user_id, action, occurred_at)
select invitation.id, event.actor, event.action, event.event_at
from public.platform_team_invitations invitation
cross join lateral (values
  (invitation.invited_by, case when invitation.replaces_id is null then 'platform.invitation.created'
    else 'platform.invitation.replaced' end, invitation.created_at),
  (invitation.accepted_by, 'platform.invitation.accepted', invitation.accepted_at),
  (invitation.revoked_by, 'platform.invitation.revoked', invitation.revoked_at)
) event(actor, action, event_at)
where event.event_at is not null
on conflict (invitation_id, action) do nothing;

create or replace function public.list_platform_team_audit(
  p_actor text, p_before_at timestamptz, p_before_id uuid
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner'
      and (p_before_at is null) = (p_before_id is null) then coalesce((
    select jsonb_agg(entry.details || jsonb_build_object('eventId', entry.id, 'occurredAt', entry.event_at)
      order by entry.event_at desc, entry.id desc)
    from (
      (select id, occurred_at as event_at, jsonb_build_object(
         'action', 'platform.member.updated', 'actorId', actor_user_id, 'memberId', member_user_id,
         'previousRole', previous_role, 'newRole', new_role,
         'previousStatus', previous_status, 'newStatus', new_status
       ) as details
       from public.platform_team_member_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      union all
      (select id, accessed_at as event_at, jsonb_build_object(
         'action', action, 'actorId', actor_user_id, 'actorRole', actor_role,
         'brandId', brand_id, 'scopeId', scope_id
       ) as details
       from public.platform_team_workspace_access_audit
       where p_before_at is null or (accessed_at, id) < (p_before_at, p_before_id)
       order by accessed_at desc, id desc limit 50)
      union all
      (select id, occurred_at as event_at, jsonb_build_object(
        'action', action, 'actorId', actor_user_id, 'invitationId', invitation_id
       ) as details
       from public.platform_team_invitation_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      order by event_at desc, id desc limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;
