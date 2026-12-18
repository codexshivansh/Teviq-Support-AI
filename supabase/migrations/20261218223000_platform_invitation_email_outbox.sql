create table public.platform_invitation_email_outbox (
  invitation_id uuid primary key references public.platform_team_invitations(id) on delete restrict,
  encrypted_code jsonb not null check (jsonb_typeof(encrypted_code) = 'object' and octet_length(encrypted_code::text) <= 1024),
  created_at timestamptz not null default clock_timestamp()
);
alter table public.platform_invitation_email_outbox enable row level security;
revoke all on public.platform_invitation_email_outbox from public, anon, authenticated, service_role;

create function public.queue_platform_team_invitation_email(
  p_actor text, p_email text, p_role text, p_token_hash text, p_invitation_id uuid,
  p_test_recipient text, p_encrypted_code jsonb
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  queued_id uuid;
begin
  if p_test_recipient is null or p_test_recipient !~ '^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$'
     or jsonb_typeof(p_encrypted_code) is distinct from 'object' then
    return null;
  end if;
  if p_invitation_id is null then
    if p_email is distinct from p_test_recipient then return null; end if;
  elsif not exists (
    select from public.platform_team_invitations where id = p_invitation_id and invitee_email = p_test_recipient
  ) then
    return null;
  end if;

  queued_id := public.reserve_platform_team_invitation(p_actor, p_email, p_role, p_token_hash, p_invitation_id);
  if queued_id is not null then
    insert into public.platform_invitation_email_outbox(invitation_id, encrypted_code)
    values (queued_id, p_encrypted_code);
  end if;
  return queued_id;
end;
$$;

revoke all on function public.queue_platform_team_invitation_email(text,text,text,text,uuid,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.queue_platform_team_invitation_email(text,text,text,text,uuid,text,jsonb)
  to service_role;

create function public.clear_platform_invitation_email_outbox()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.platform_invitation_email_outbox where invitation_id = new.id;
  return new;
end;
$$;
revoke all on function public.clear_platform_invitation_email_outbox()
  from public, anon, authenticated, service_role;

create trigger clear_platform_invitation_email_outbox
after update of revoked_at, accepted_at on public.platform_team_invitations
for each row when (
  (old.revoked_at is null and new.revoked_at is not null)
  or (old.accepted_at is null and new.accepted_at is not null)
)
execute function public.clear_platform_invitation_email_outbox();

alter table public.platform_invitation_email_outbox
  alter column encrypted_code drop not null,
  add column state text not null default 'queued' check (state in ('queued', 'accepted', 'needs_review')),
  add column attempts integer not null default 0,
  add column next_attempt_at timestamptz not null default clock_timestamp(),
  add column first_attempt_at timestamptz,
  add column lease uuid,
  add column lease_until timestamptz,
  add column provider_id uuid,
  add constraint platform_invitation_email_payload_state check ((state = 'queued') = (encrypted_code is not null)),
  add constraint platform_invitation_email_provider_state check ((state = 'accepted') = (provider_id is not null));

create function public.claim_platform_invitation_email(p_recipient text, p_lease uuid)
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
      or public.platform_team_role(invite.invited_by) is distinct from 'platform_owner');

  select outbox.invitation_id into target
  from public.platform_invitation_email_outbox outbox
  join public.platform_team_invitations invite on invite.id = outbox.invitation_id
  where invite.invitee_email = p_recipient and invite.accepted_at is null
    and invite.revoked_at is null and invite.expires_at > checked_at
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

create function public.read_platform_invitation_email(p_id uuid, p_lease uuid, p_recipient text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('encryptedCode', outbox.encrypted_code, 'tokenHash', invite.credential_hash)
  from public.platform_invitation_email_outbox outbox
  join public.platform_team_invitations invite on invite.id = outbox.invitation_id
  where invite.id = p_id and outbox.state = 'queued' and outbox.lease = p_lease
    and outbox.lease_until > statement_timestamp() and invite.invitee_email = p_recipient
    and invite.accepted_at is null and invite.revoked_at is null and invite.expires_at > statement_timestamp()
    and public.platform_team_role(invite.invited_by) = 'platform_owner';
$$;

create function public.finish_platform_invitation_email(p_id uuid, p_lease uuid, p_state text, p_provider_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_state is null or p_state not in ('queued', 'accepted', 'needs_review')
     or ((p_state = 'accepted') <> (p_provider_id is not null)) then return false; end if;
  update public.platform_invitation_email_outbox
  set state = p_state, provider_id = p_provider_id, lease = null, lease_until = null,
      encrypted_code = case when p_state = 'queued' then encrypted_code else null end,
      next_attempt_at = clock_timestamp() + interval '1 minute'
  where invitation_id = p_id and state = 'queued' and lease = p_lease and lease_until > clock_timestamp();
  return found;
end;
$$;

revoke all on function public.claim_platform_invitation_email(text, uuid),
  public.read_platform_invitation_email(uuid, uuid, text),
  public.finish_platform_invitation_email(uuid, uuid, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_platform_invitation_email(text, uuid),
  public.read_platform_invitation_email(uuid, uuid, text),
  public.finish_platform_invitation_email(uuid, uuid, text, uuid)
  to service_role;

create or replace function public.list_platform_team_invitations(p_actor text, p_after uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then coalesce((
    select jsonb_agg(jsonb_build_object(
      'invitationId', invite.id,
      'email', invite.invitee_email,
      'role', invite.role,
      'invitedBy', invite.invited_by,
      'createdAt', invite.created_at,
      'expiresAt', invite.expires_at,
      'emailState', invite.email_state,
      'status', case
        when invite.accepted_at is not null then 'accepted'
        when invite.revoked_at is not null then 'revoked'
        when invite.expires_at <= statement_timestamp() then 'expired'
        else 'pending'
      end
    ) order by invite.id)
    from (
      select entry.id, entry.invitee_email, entry.role, entry.invited_by, entry.created_at,
        entry.expires_at, entry.accepted_at, entry.revoked_at, outbox.state as email_state
      from public.platform_team_invitations entry
      left join public.platform_invitation_email_outbox outbox on outbox.invitation_id = entry.id
      where p_after is null or entry.id > p_after
      order by entry.id limit 50
    ) invite
  ), '[]'::jsonb) end;
$$;
