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

  begin
    insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
      values(p_user,invitation.role,'active',invitation.invited_by,'platform-invitation:'||invitation.id,action_at)
      on conflict(user_id) do nothing;
    if not found then return false; end if;

    update public.platform_team_invitations set accepted_at=action_at,accepted_by=p_user where id=invitation.id;

    -- Membership uniqueness checks and the invitation's write triggers can
    -- wait on other transactions. Roll back all acceptance writes on expiry.
    action_at:=clock_timestamp();
    if invitation.expires_at<=action_at
      or not public.platform_invitation_authority(invitation.invited_by,invitation.role,invitation.delegation_id,action_at)
    then
      raise exception using errcode='P0015', message='Platform invitation expired during acceptance';
    end if;
  exception when sqlstate 'P0015' then
    return false;
  end;
  return true;
end;
$$;
