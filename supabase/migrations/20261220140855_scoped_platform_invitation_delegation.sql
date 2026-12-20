-- A grant permits one lower Platform role. Invitations remain separate from
-- workspace grants, and keep the original 48-hour credential lifetime.
create table public.platform_invitation_delegations (
  id uuid primary key default gen_random_uuid(),
  member_id text not null references public.platform_team_members(user_id) on delete restrict,
  invited_role text not null check (invited_role in ('technical_admin','operations_manager','support_staff')),
  granted_by text not null references public.platform_team_members(user_id) on delete restrict,
  granted_at timestamptz not null,
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at>granted_at),
  revoked_at timestamptz check (revoked_at>=granted_at),
  revoked_by text references public.platform_team_members(user_id) on delete restrict,
  revoked_reason text check (revoked_reason in ('owner_revoked','authority_changed')),
  check (member_id<>granted_by),
  check ((revoked_at is null)=(revoked_reason is null)),
  check ((revoked_by is not null)=coalesce(revoked_reason='owner_revoked',false))
);
alter table public.platform_invitation_delegations enable row level security;
revoke all on public.platform_invitation_delegations from public, anon, authenticated, service_role;
create index platform_invitation_delegation_member_role_idx
  on public.platform_invitation_delegations(member_id,invited_role,expires_at) where revoked_at is null;
create index platform_invitation_delegation_grantor_idx
  on public.platform_invitation_delegations(granted_by) where revoked_at is null;

alter table public.platform_team_invitations add column delegation_id uuid
  references public.platform_invitation_delegations(id) on delete restrict;
create index platform_team_invitation_delegation_pending_idx on public.platform_team_invitations(delegation_id)
  where delegation_id is not null and accepted_at is null and revoked_at is null;

create function public.platform_invitation_authority(p_inviter text,p_role text,p_delegation uuid,p_at timestamptz)
returns boolean language sql stable security definer set search_path = '' as $$
  select case when p_delegation is null then public.platform_team_role(p_inviter) is not distinct from 'platform_owner'
    else public.platform_team_role(p_inviter) is not distinct from 'cofounder_admin' and exists (
      select from public.platform_invitation_delegations grant_row
       where grant_row.id=p_delegation and grant_row.member_id=p_inviter and grant_row.invited_role=p_role
         and grant_row.revoked_at is null and grant_row.granted_at<=p_at and grant_row.expires_at>p_at
         and public.platform_team_role(grant_row.granted_by)='platform_owner'
    ) end
$$;
revoke all on function public.platform_invitation_authority(text,text,uuid,timestamptz)
  from public, anon, authenticated, service_role;

create function public.end_platform_invitation_delegation_on_authority_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status='active' and old.role in ('platform_owner','cofounder_admin')
    and (new.status<>'active' or old.role<>new.role) then
    update public.platform_invitation_delegations d set revoked_at=clock_timestamp(),revoked_reason='authority_changed'
    where d.revoked_at is null and (d.granted_by=old.user_id or d.member_id=old.user_id);
  end if;
  return new;
end;
$$;
revoke all on function public.end_platform_invitation_delegation_on_authority_change()
  from public, anon, authenticated, service_role;
create trigger end_platform_invitation_delegation_on_authority_change
  after update of role,status on public.platform_team_members
  for each row execute function public.end_platform_invitation_delegation_on_authority_change();

create function public.clear_delegated_platform_invitation_secrets()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.platform_invitation_email_outbox outbox
    set state='needs_review',encrypted_code=null,lease=null,lease_until=null
    from public.platform_team_invitations invite
    where invite.delegation_id=new.id and invite.accepted_at is null and invite.revoked_at is null
      and invite.id=outbox.invitation_id and outbox.state='queued';
  return new;
end;
$$;
revoke all on function public.clear_delegated_platform_invitation_secrets()
  from public, anon, authenticated, service_role;
create trigger clear_delegated_platform_invitation_secrets
  after update of revoked_at on public.platform_invitation_delegations
  for each row when(old.revoked_at is null and new.revoked_at is not null)
  execute function public.clear_delegated_platform_invitation_secrets();

create function public.grant_platform_invitation_delegation(p_actor text,p_member text,p_role text,p_expires timestamptz)
returns uuid language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  grant_id uuid;
  granted timestamptz;
begin
  if p_actor=p_member or p_role is null or p_role not in ('technical_admin','operations_manager','support_staff')
    or p_expires is null or not isfinite(p_expires) then return null; end if;
  perform 1 from public.platform_team_members where user_id in (p_actor,p_member) order by user_id for update;
  granted:=clock_timestamp();
  if public.platform_team_role(p_actor) is distinct from 'platform_owner'
    or public.platform_team_role(p_member) is distinct from 'cofounder_admin' or p_expires<=granted then return null; end if;

  select id into grant_id from public.platform_invitation_delegations
    where member_id=p_member and invited_role=p_role and revoked_at is null and expires_at>granted
    order by expires_at desc,id limit 1;
  if found then
    if exists(select from public.platform_invitation_delegations where id=grant_id and granted_by=p_actor and expires_at=p_expires)
    then return grant_id; end if;
    return null;
  end if;
  insert into public.platform_invitation_delegations(member_id,invited_role,granted_by,granted_at,expires_at)
    values(p_member,p_role,p_actor,granted,p_expires) returning id into grant_id;
  return grant_id;
end;
$$;

create function public.revoke_platform_invitation_delegation(p_actor text,p_member text,p_delegation uuid)
returns boolean language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  grantor text;
begin
  select granted_by into grantor from public.platform_invitation_delegations where id=p_delegation and member_id=p_member;
  if not found then return false; end if;
  perform 1 from public.platform_team_members where user_id in (p_actor,p_member,grantor) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner' then return false; end if;
  update public.platform_invitation_delegations set revoked_at=clock_timestamp(),revoked_by=p_actor,revoked_reason='owner_revoked'
    where id=p_delegation and revoked_at is null;
  return true;
end;
$$;

create function public.list_platform_invitation_delegations(p_actor text,p_member text,p_after uuid)
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
begin
  perform 1 from public.platform_team_members where user_id=p_actor and role='platform_owner' and status='active'
    and verified_at<=statement_timestamp() for share;
  if not found then return null; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id',d.id,'role',d.invited_role,'grantedBy',d.granted_by,
      'grantedAt',d.granted_at,'expiresAt',d.expires_at,'revokedAt',d.revoked_at,'revokedBy',d.revoked_by,'reason',d.revoked_reason)
      order by d.id)
    from (select * from public.platform_invitation_delegations where member_id=p_member and (p_after is null or id>p_after)
      order by id limit 50) d
  ),'[]'::jsonb);
end;
$$;

create function public.read_platform_invitation_permissions(p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case public.platform_team_role(p_actor)
    when 'platform_owner' then jsonb_build_array(
      jsonb_build_object('role','cofounder_admin','expiresAt',null),jsonb_build_object('role','technical_admin','expiresAt',null),
      jsonb_build_object('role','operations_manager','expiresAt',null),jsonb_build_object('role','support_staff','expiresAt',null))
    when 'cofounder_admin' then coalesce((select jsonb_agg(jsonb_build_object('role',invited_role,'expiresAt',expiry) order by invited_role)
      from (select invited_role,max(expires_at) expiry from public.platform_invitation_delegations d
        where d.member_id=p_actor and public.platform_invitation_authority(p_actor,d.invited_role,d.id,statement_timestamp())
        group by invited_role) available),'[]'::jsonb)
    else null end
$$;

revoke all on function public.grant_platform_invitation_delegation(text,text,text,timestamptz),
  public.revoke_platform_invitation_delegation(text,text,uuid),public.list_platform_invitation_delegations(text,text,uuid),
  public.read_platform_invitation_permissions(text) from public, anon, authenticated, service_role;
grant execute on function public.grant_platform_invitation_delegation(text,text,text,timestamptz),
  public.revoke_platform_invitation_delegation(text,text,uuid),public.list_platform_invitation_delegations(text,text,uuid),
  public.read_platform_invitation_permissions(text) to service_role;

create or replace function public.reserve_platform_team_invitation(
  p_actor text,p_email text,p_role text,p_credential_hash text,p_replaces uuid default null
)
returns uuid language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  email text:=lower(btrim(p_email));
  replacement public.platform_team_invitations%rowtype;
  grant_row public.platform_invitation_delegations%rowtype;
  actor_role text;
  action_at timestamptz;
  invitation_id uuid;
begin
  if coalesce(p_credential_hash,'') !~ '^[a-f0-9]{64}$' or (p_replaces is null and (
    email is null or char_length(email)>254 or email !~ '^[^[:space:]@]+@[^[:space:]@]+$' or
    p_role is null or p_role not in ('cofounder_admin','technical_admin','operations_manager','support_staff')
  )) or (p_replaces is not null and (p_email is not null or p_role is not null)) then return null; end if;

  if p_replaces is not null then
    select * into replacement from public.platform_team_invitations where id=p_replaces;
    if not found then return null; end if;
    email:=replacement.invitee_email;
    p_role:=replacement.role;
  end if;

  actor_role:=public.platform_team_role(p_actor);
  if actor_role='cofounder_admin' then
    if p_replaces is not null and (replacement.invited_by<>p_actor or replacement.delegation_id is null) then return null; end if;
    select * into grant_row from public.platform_invitation_delegations d where d.member_id=p_actor and d.invited_role=p_role
      and (p_replaces is null or d.id=replacement.delegation_id) and d.revoked_at is null and d.expires_at>clock_timestamp()
      order by d.expires_at desc,d.id limit 1;
    if not found then return null; end if;
  elsif actor_role is distinct from 'platform_owner' then return null; end if;
  perform 1 from public.platform_team_members where user_id in (p_actor,grant_row.granted_by) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from actor_role then return null; end if;
  if grant_row.id is not null then
    perform 1 from public.platform_invitation_delegations where id=grant_row.id for share;
    if not found then return null; end if;
  end if;

  -- Same key and hourly budget as direct Owner issuance.
  perform pg_advisory_xact_lock(hashtextextended('platform-invite:'||email,0));
  if p_replaces is not null then
    perform 1 from public.platform_team_invitations where id=p_replaces and accepted_at is null and revoked_at is null for update;
    if not found then return null; end if;
  end if;
  action_at:=clock_timestamp();
  if not public.platform_invitation_authority(p_actor,p_role,grant_row.id,action_at)
    or exists (select from public.platform_team_invitations i where invitee_email=email and accepted_at is null
      and revoked_at is null and expires_at>action_at and id is distinct from p_replaces
      and public.platform_invitation_authority(i.invited_by,i.role,i.delegation_id,action_at))
    or (select count(*) from public.platform_team_invitations where invited_by=p_actor
      and created_at>=action_at-interval '1 hour')>=20 then return null; end if;

  if p_replaces is not null then
    update public.platform_team_invitations set revoked_at=action_at,revoked_by=p_actor where id=p_replaces;
  end if;
  insert into public.platform_team_invitations(invitee_email,role,invited_by,replaces_id,credential_hash,created_at,expires_at,delegation_id)
    values(email,p_role,p_actor,p_replaces,p_credential_hash,action_at,action_at+interval '48 hours',grant_row.id)
    returning id into invitation_id;
  return invitation_id;
end;
$$;

create or replace function public.accept_platform_team_invitation(p_user text,p_verified_emails text[],p_credential_hash text)
returns boolean language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  invitation public.platform_team_invitations%rowtype;
  grantor text;
  action_at timestamptz;
begin
  if p_user is null or btrim(p_user)='' or coalesce(p_credential_hash,'') !~ '^[a-f0-9]{64}$' then return false; end if;
  select * into invitation from public.platform_team_invitations where credential_hash=p_credential_hash;
  if not found or invitation.invited_by=p_user then return false; end if;
  if invitation.delegation_id is not null then
    select granted_by into grantor from public.platform_invitation_delegations where id=invitation.delegation_id;
  end if;
  -- Lock the grantor and inviter in the same order as administrative writes.
  perform 1 from public.platform_team_members where user_id in (invitation.invited_by,grantor) order by user_id for share;
  if invitation.delegation_id is not null then
    perform 1 from public.platform_invitation_delegations where id=invitation.delegation_id for share;
    if not found then return false; end if;
  end if;
  select * into invitation from public.platform_team_invitations where credential_hash=p_credential_hash for update;
  action_at:=clock_timestamp();
  if not found or invitation.accepted_at is not null or invitation.revoked_at is not null
    or invitation.expires_at<=action_at or not exists(select from unnest(p_verified_emails) verified(email)
      where lower(btrim(verified.email))=invitation.invitee_email)
    or not public.platform_invitation_authority(invitation.invited_by,invitation.role,invitation.delegation_id,action_at)
  then return false; end if;

  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values(p_user,invitation.role,'active',invitation.invited_by,'platform-invitation:'||invitation.id,action_at)
    on conflict(user_id) do nothing;
  if not found then return false; end if;
  update public.platform_team_invitations set accepted_at=action_at,accepted_by=p_user where id=invitation.id;
  return true;
end;
$$;

create or replace function public.revoke_platform_team_invitation(p_actor text,p_invitation uuid)
returns boolean language plpgsql security definer set search_path = '' set lock_timeout = '5s' as $$
declare
  invitation public.platform_team_invitations%rowtype;
  grantor text;
  active_role text;
begin
  select * into invitation from public.platform_team_invitations where id=p_invitation;
  if not found then return false; end if;
  active_role:=public.platform_team_role(p_actor);
  if active_role='cofounder_admin' then
    if invitation.invited_by<>p_actor or invitation.delegation_id is null then return false; end if;
    select granted_by into grantor from public.platform_invitation_delegations where id=invitation.delegation_id;
  elsif active_role is distinct from 'platform_owner' then return false; end if;
  perform 1 from public.platform_team_members where user_id in (p_actor,grantor) order by user_id for share;
  if active_role is distinct from public.platform_team_role(p_actor) then return false; end if;
  if active_role='cofounder_admin' then
    perform 1 from public.platform_invitation_delegations where id=invitation.delegation_id for share;
    if not found or not public.platform_invitation_authority(p_actor,invitation.role,invitation.delegation_id,clock_timestamp())
      then return false; end if;
  end if;
  select * into invitation from public.platform_team_invitations where id=p_invitation for update;
  if not found or invitation.accepted_at is not null then return false; end if;
  if active_role='cofounder_admin' and not public.platform_invitation_authority(p_actor,invitation.role,invitation.delegation_id,clock_timestamp())
    then return false; end if;
  if invitation.revoked_at is not null then return true; end if;
  update public.platform_team_invitations set revoked_at=clock_timestamp(),revoked_by=p_actor where id=p_invitation;
  return true;
end;
$$;

create or replace function public.list_platform_team_invitations(p_actor text,p_after uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with actor as (select public.platform_team_role(p_actor) as role, public.read_platform_invitation_permissions(p_actor) as permissions)
  select case when actor.role='platform_owner' or (actor.role='cofounder_admin' and jsonb_array_length(actor.permissions)>0)
    then coalesce((
    select jsonb_agg(jsonb_build_object('invitationId',invite.id,'email',invite.invitee_email,'role',invite.role,
      'invitedBy',invite.invited_by,'createdAt',invite.created_at,'expiresAt',invite.expires_at,'emailState',invite.email_state,
      'status',case when invite.accepted_at is not null then 'accepted'
        when invite.revoked_at is not null or not public.platform_invitation_authority(
          invite.invited_by,invite.role,invite.delegation_id,statement_timestamp()) then 'revoked'
        when invite.expires_at<=statement_timestamp() then 'expired' else 'pending' end
    ) order by invite.id)
    from (
      select entry.*,outbox.state as email_state from public.platform_team_invitations entry
      left join public.platform_invitation_email_outbox outbox on outbox.invitation_id=entry.id
      where (p_after is null or entry.id>p_after)
        and (actor.role='platform_owner' or (entry.invited_by=p_actor and entry.delegation_id is not null
          and public.platform_invitation_authority(p_actor,entry.role,entry.delegation_id,statement_timestamp())))
      order by entry.id limit 50
    ) invite
  ),'[]'::jsonb) end from actor
$$;

create or replace function public.claim_platform_invitation_email(p_recipient text, p_lease uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_recipient is null
    or p_recipient !~ '^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$' then
    return null;
  end if;

  update public.platform_invitation_email_outbox outbox
  set state = 'needs_review', encrypted_code = null, lease = null, lease_until = null
  from public.platform_team_invitations invite
  where invite.id = outbox.invitation_id and invite.invitee_email = p_recipient
    and outbox.state = 'queued' and (outbox.lease_until is null or outbox.lease_until <= checked_at)
    and (outbox.attempts >= 8 or outbox.first_attempt_at <= checked_at - interval '2 hours'
      or invite.expires_at <= checked_at
      or not public.platform_invitation_authority(invite.invited_by,invite.role,invite.delegation_id,checked_at));

  select outbox.invitation_id into target
  from public.platform_invitation_email_outbox outbox
  join public.platform_team_invitations invite on invite.id = outbox.invitation_id
  where invite.invitee_email = p_recipient and invite.accepted_at is null
    and invite.revoked_at is null and invite.expires_at > checked_at
    and public.platform_invitation_authority(invite.invited_by,invite.role,invite.delegation_id,checked_at)
    and outbox.state = 'queued' and outbox.next_attempt_at <= checked_at
    and (outbox.lease_until is null or outbox.lease_until <= checked_at)
  order by outbox.next_attempt_at, outbox.invitation_id
  for update of outbox skip locked limit 1;
  if not found then return null; end if;

  update public.platform_invitation_email_outbox
  set lease = p_lease, lease_until = checked_at + interval '1 minute', attempts = attempts + 1,
      first_attempt_at = coalesce(first_attempt_at, checked_at)
  where invitation_id = target;
  return target;
end;
$$;

create or replace function public.read_platform_invitation_email(p_id uuid, p_lease uuid, p_recipient text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('encryptedCode', outbox.encrypted_code, 'tokenHash', invite.credential_hash)
  from public.platform_invitation_email_outbox outbox
  join public.platform_team_invitations invite on invite.id = outbox.invitation_id
  where invite.id = p_id and outbox.state = 'queued' and outbox.lease = p_lease
    and outbox.lease_until > statement_timestamp() and invite.invitee_email = p_recipient
    and invite.accepted_at is null and invite.revoked_at is null and invite.expires_at > statement_timestamp()
    and public.platform_invitation_authority(invite.invited_by,invite.role,invite.delegation_id,statement_timestamp());
$$;

