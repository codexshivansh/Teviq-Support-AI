create or replace function public.workspace_team_activity_events(p_user_id text)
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
  where invite.accepted_user_id = p_user_id and invite.accepted_at is not null
  union all
  select 'invite-created:' || invite.id, invite.brand_id, invite.created_at, 'invitation_created',
    invite.role, null, null, null
  from public.workspace_team_invitations invite
  where invite.inviter_user_id = p_user_id
  union all
  select 'invite-ended:' || invite.id, invite.brand_id,
    coalesce(invite.accepted_at, invite.revoked_at, invite.expires_at),
    case when invite.accepted_at is not null then 'invitee_joined'
         when invite.revoked_at is not null then 'invitation_revoked'
         else 'invitation_expired' end,
    invite.role, null, null, null
  from public.workspace_team_invitations invite
  where invite.inviter_user_id = p_user_id and (
    invite.accepted_at is not null or invite.revoked_at is not null or invite.expires_at <= statement_timestamp()
  );
$$;
create index workspace_team_invitations_inviter_activity_idx
  on public.workspace_team_invitations (inviter_user_id, created_at desc, id);
