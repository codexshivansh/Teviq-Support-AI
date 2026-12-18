create table public.platform_team_invitations (
  id uuid primary key default gen_random_uuid(),
  invitee_email text not null check (
    char_length(invitee_email) between 3 and 254
    and invitee_email = lower(btrim(invitee_email))
    and invitee_email ~ '^[^[:space:]@]+@[^[:space:]@]+$'
  ),
  role text not null check (role in ('cofounder_admin', 'technical_admin', 'operations_manager', 'support_staff')),
  invited_by text not null references public.platform_team_members(user_id),
  replaces_id uuid unique references public.platform_team_invitations(id),
  credential_hash text not null unique check (credential_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null check (expires_at = created_at + interval '48 hours'),
  accepted_at timestamptz,
  accepted_by text references public.platform_team_members(user_id),
  revoked_at timestamptz,
  revoked_by text references public.platform_team_members(user_id),
  check ((accepted_at is null) = (accepted_by is null)),
  check ((revoked_at is null) = (revoked_by is null)),
  check (accepted_at is null or (revoked_at is null and accepted_at >= created_at and accepted_at < expires_at)),
  check (revoked_at is null or revoked_at >= created_at)
);
alter table public.platform_team_invitations enable row level security;
revoke all on public.platform_team_invitations from public, anon, authenticated, service_role;
create index platform_team_invitations_open_email_idx
  on public.platform_team_invitations (invitee_email, expires_at)
  where accepted_at is null and revoked_at is null;
create index platform_team_invitations_inviter_created_idx
  on public.platform_team_invitations (invited_by, created_at desc);

create function public.reserve_platform_team_invitation(
  p_actor text, p_email text, p_role text, p_credential_hash text, p_replaces uuid default null
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  email text := lower(btrim(p_email));
  action_at timestamptz;
  invitation_id uuid;
begin
  if p_credential_hash is null or p_credential_hash !~ '^[a-f0-9]{64}$'
     or (p_replaces is null and (
       email is null or char_length(email) > 254 or email !~ '^[^[:space:]@]+@[^[:space:]@]+$'
       or p_role is null or p_role not in ('cofounder_admin', 'technical_admin', 'operations_manager', 'support_staff')
     )) or (p_replaces is not null and (p_email is not null or p_role is not null)) then
    return null;
  end if;

  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp() for update;
  if not found then return null; end if;

  if p_replaces is not null then
    select invitee_email, role into email, p_role from public.platform_team_invitations where id = p_replaces;
    if not found then return null; end if;
  end if;

  -- Serialize duplicate checks across owners without sharing a lock with customer invitations.
  perform pg_advisory_xact_lock(hashtextextended('platform-invite:' || email, 0));
  if p_replaces is not null then
    perform 1 from public.platform_team_invitations
      where id = p_replaces and accepted_at is null and revoked_at is null for update;
    if not found then return null; end if;
  end if;
  action_at := clock_timestamp();
  if exists (
    select from public.platform_team_invitations
    where invitee_email = email and accepted_at is null and revoked_at is null
      and expires_at > action_at and id is distinct from p_replaces
  ) or (
    select count(*) from public.platform_team_invitations
    where invited_by = p_actor and created_at >= action_at - interval '1 hour'
  ) >= 20 then
    return null;
  end if;
  if p_replaces is not null then
    update public.platform_team_invitations set revoked_at = action_at, revoked_by = p_actor
      where id = p_replaces;
  end if;
  insert into public.platform_team_invitations
    (invitee_email, role, invited_by, replaces_id, credential_hash, created_at, expires_at)
  values (email, p_role, p_actor, p_replaces, p_credential_hash, action_at, action_at + interval '48 hours')
  returning id into invitation_id;
  return invitation_id;
end;
$$;

create function public.accept_platform_team_invitation(
  p_user text, p_verified_emails text[], p_credential_hash text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  invitation public.platform_team_invitations%rowtype;
  inviter text;
  action_at timestamptz;
begin
  if p_user is null or btrim(p_user) = '' or p_credential_hash is null
     or p_credential_hash !~ '^[a-f0-9]{64}$' then return false; end if;

  select invited_by into inviter from public.platform_team_invitations where credential_hash = p_credential_hash;
  if not found or inviter = p_user then return false; end if;

  perform 1 from public.platform_team_members
    where user_id = inviter and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp() for share;
  if not found then return false; end if;

  select * into invitation from public.platform_team_invitations
    where credential_hash = p_credential_hash for update;
  action_at := clock_timestamp();
  if not found or invitation.accepted_at is not null or invitation.revoked_at is not null
     or invitation.expires_at <= action_at or not exists (
       select from unnest(p_verified_emails) as verified(email)
       where lower(btrim(verified.email)) = invitation.invitee_email
     ) then return false; end if;

  insert into public.platform_team_members (
    user_id, role, status, verified_by, verification_reference, verified_at
  ) values (p_user, invitation.role, 'active', inviter, 'platform-invitation:' || invitation.id, action_at)
  on conflict (user_id) do nothing;
  if not found then return false; end if;
  update public.platform_team_invitations set accepted_at = action_at, accepted_by = p_user where id = invitation.id;
  return true;
end;
$$;

revoke all on function public.reserve_platform_team_invitation(text,text,text,text,uuid) from public, anon, authenticated, service_role;
revoke all on function public.accept_platform_team_invitation(text,text[],text) from public, anon, authenticated, service_role;
grant execute on function public.reserve_platform_team_invitation(text,text,text,text,uuid) to service_role;
grant execute on function public.accept_platform_team_invitation(text,text[],text) to service_role;

create function public.revoke_platform_team_invitation(p_actor text, p_invitation uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  invitation public.platform_team_invitations%rowtype;
begin
  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp() for share;
  if not found then return false; end if;

  select * into invitation from public.platform_team_invitations where id = p_invitation for update;
  if not found or invitation.accepted_at is not null then return false; end if;
  if invitation.revoked_at is not null then return true; end if;
  update public.platform_team_invitations set revoked_at = clock_timestamp(), revoked_by = p_actor
    where id = invitation.id;
  return true;
end;
$$;

revoke all on function public.revoke_platform_team_invitation(text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.revoke_platform_team_invitation(text,uuid) to service_role;

create function public.list_platform_team_invitations(p_actor text, p_after uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then coalesce((
    select jsonb_agg(jsonb_build_object(
      'invitationId', invite.id,
      'email', invite.invitee_email,
      'role', invite.role,
      'invitedBy', invite.invited_by,
      'createdAt', invite.created_at,
      'expiresAt', invite.expires_at,
      'status', case
        when invite.accepted_at is not null then 'accepted'
        when invite.revoked_at is not null then 'revoked'
        when invite.expires_at <= statement_timestamp() then 'expired'
        else 'pending'
      end
    ) order by invite.id)
    from (
      select id, invitee_email, role, invited_by, created_at, expires_at, accepted_at, revoked_at
      from public.platform_team_invitations
      where p_after is null or id > p_after
      order by id limit 50
    ) invite
  ), '[]'::jsonb) end;
$$;

revoke all on function public.list_platform_team_invitations(text,uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_platform_team_invitations(text,uuid) to service_role;
