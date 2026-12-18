alter table public.workspace_invitation_email_outbox
  alter column encrypted_code drop not null,
  add column state text not null default 'queued' check (state in ('queued', 'accepted', 'needs_review')),
  add column attempts integer not null default 0,
  add column next_attempt_at timestamptz not null default clock_timestamp(),
  add column first_attempt_at timestamptz,
  add column lease uuid,
  add column lease_until timestamptz,
  add column provider_id uuid,
  add constraint workspace_invitation_email_payload_state check ((state = 'queued') = (encrypted_code is not null)),
  add constraint workspace_invitation_email_provider_state check ((state = 'accepted') = (provider_id is not null));

create function public.claim_workspace_invitation_email(p_brand text, p_recipient text, p_lease uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_recipient is null
    or p_recipient !~ '^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$' then
    return null;
  end if;

  update public.workspace_invitation_email_outbox outbox
  set state = 'needs_review', encrypted_code = null, lease = null, lease_until = null
  from public.workspace_team_invitations invite
  where invite.id = outbox.invitation_id and invite.brand_id = p_brand and invite.email = p_recipient
    and outbox.state = 'queued' and (outbox.lease_until is null or outbox.lease_until <= checked_at)
    and (outbox.attempts >= 8 or outbox.first_attempt_at <= checked_at - interval '2 hours'
      or invite.expires_at <= checked_at
      or public.workspace_team_role(invite.inviter_user_id, invite.brand_id) is distinct from 'owner');

  select outbox.invitation_id into target
  from public.workspace_invitation_email_outbox outbox
  join public.workspace_team_invitations invite on invite.id = outbox.invitation_id
  where invite.brand_id = p_brand and invite.email = p_recipient and invite.accepted_at is null
    and invite.revoked_at is null and invite.expires_at > checked_at
    and outbox.state = 'queued' and outbox.next_attempt_at <= checked_at
    and (outbox.lease_until is null or outbox.lease_until <= checked_at)
  order by outbox.next_attempt_at, outbox.invitation_id
  for update of outbox skip locked limit 1;
  if not found then return null; end if;

  update public.workspace_invitation_email_outbox
  set lease = p_lease, lease_until = checked_at + interval '1 minute', attempts = attempts + 1,
      first_attempt_at = coalesce(first_attempt_at, checked_at)
  where invitation_id = target;
  return target;
end;
$$;

create function public.read_workspace_invitation_email(p_id uuid, p_lease uuid, p_brand text, p_recipient text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('encryptedCode', outbox.encrypted_code, 'tokenHash', invite.token_hash)
  from public.workspace_invitation_email_outbox outbox
  join public.workspace_team_invitations invite on invite.id = outbox.invitation_id
  where invite.id = p_id and outbox.state = 'queued' and outbox.lease = p_lease
    and outbox.lease_until > statement_timestamp() and invite.brand_id = p_brand and invite.email = p_recipient
    and invite.accepted_at is null and invite.revoked_at is null and invite.expires_at > statement_timestamp()
    and public.workspace_team_role(invite.inviter_user_id, invite.brand_id) = 'owner';
$$;

create function public.finish_workspace_invitation_email(p_id uuid, p_lease uuid, p_state text, p_provider_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_state is null or p_state not in ('queued', 'accepted', 'needs_review')
     or ((p_state = 'accepted') <> (p_provider_id is not null)) then return false; end if;
  update public.workspace_invitation_email_outbox
  set state = p_state, provider_id = p_provider_id, lease = null, lease_until = null,
      encrypted_code = case when p_state = 'queued' then encrypted_code else null end,
      next_attempt_at = clock_timestamp() + interval '1 minute'
  where invitation_id = p_id and state = 'queued' and lease = p_lease and lease_until > clock_timestamp();
  return found;
end;
$$;

revoke all on function public.claim_workspace_invitation_email(text, text, uuid),
  public.read_workspace_invitation_email(uuid, uuid, text, text),
  public.finish_workspace_invitation_email(uuid, uuid, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_invitation_email(text, text, uuid),
  public.read_workspace_invitation_email(uuid, uuid, text, text),
  public.finish_workspace_invitation_email(uuid, uuid, text, uuid)
  to service_role;
