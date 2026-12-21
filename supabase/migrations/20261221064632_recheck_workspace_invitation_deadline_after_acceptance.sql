create or replace function public.accept_workspace_team_invitation(
  p_token_hash text, p_user_id text, p_verified_emails text[]
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  invitation public.workspace_team_invitations%rowtype;
  action_at timestamptz;
  paid_through timestamptz;
  capacity integer;
  permission record;
begin
  select * into invitation from public.workspace_team_invitations where token_hash = p_token_hash;
  if not found or coalesce(p_user_id, '') = ''
     or not coalesce(invitation.email = any(p_verified_emails), false) then
    return null;
  end if;

  -- Match reservation and billing lock order before re-reading invite state.
  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = invitation.brand_id for update;
  perform 1 from public.brands where id = invitation.brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = invitation.brand_id and owner_user_id = invitation.inviter_user_id for update;
  if not found or public.workspace_team_role(invitation.inviter_user_id, invitation.brand_id)
      is distinct from 'owner' then
    return null;
  end if;

  select * into invitation from public.workspace_team_invitations where token_hash = p_token_hash for update;
  action_at := clock_timestamp();
  if not found or invitation.revoked_at is not null or invitation.accepted_at is not null
     or invitation.expires_at <= action_at
     or invitation.inviter_user_id = p_user_id
     or not coalesce(invitation.email = any(p_verified_emails), false)
     or exists (
       select 1 from public.workspace_team_members
       where brand_id = invitation.brand_id and user_id = p_user_id
     ) then
    return null;
  end if;

  select seat_limit into capacity from public.workspace_team_paid_entitlements(invitation.brand_id);
  if capacity is null or paid_through is null or paid_through <= action_at
     or public.workspace_team_seats_claimed(invitation.brand_id, invitation.inviter_user_id, action_at) > capacity then
    return null;
  end if;

  if invitation.read_overrides <> '{}'::jsonb and not exists (
    select 1 from public.workspace_team_paid_entitlements(invitation.brand_id) where custom_permissions
  ) then
    raise exception using errcode = 'PT409', message = 'team_invitation_permissions_unavailable';
  end if;

  begin
    insert into public.workspace_team_members (brand_id, user_id, role, status, created_at)
    values (invitation.brand_id, p_user_id, invitation.role, 'active', action_at);
    for permission in select key, value from jsonb_each(invitation.read_overrides)
    loop
      if not public.set_workspace_team_read_override(
        invitation.brand_id, invitation.inviter_user_id, p_user_id, permission.key, permission.value::boolean
      ) then
        raise exception using errcode = 'PT409', message = 'team_invitation_permissions_unavailable';
      end if;
    end loop;
    update public.workspace_team_invitations
    set accepted_at = action_at, accepted_user_id = p_user_id
    where id = invitation.id;

    -- Acceptance writes include audit and email outbox triggers that can wait.
    -- If either deadline passes, roll back every acceptance write together.
    if least(invitation.expires_at, paid_through) <= clock_timestamp() then
      raise exception using errcode = 'P0015', message = 'Workspace invitation or paid entitlement expired during acceptance';
    end if;
  exception when sqlstate 'P0015' then
    return null;
  end;
  return invitation.brand_id;
end;
$$;
