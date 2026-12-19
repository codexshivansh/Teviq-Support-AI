alter table public.workspace_team_invitations
  add column read_overrides jsonb not null default '{}'::jsonb,
  add constraint workspace_team_invitation_read_overrides_check check (
    jsonb_typeof(read_overrides) = 'object'
    and (read_overrides - array['knowledge.read', 'analytics.read']) = '{}'::jsonb
    and coalesce(jsonb_typeof(read_overrides->'knowledge.read') = 'boolean', true)
    and coalesce(jsonb_typeof(read_overrides->'analytics.read') = 'boolean', true)
    and (role in ('admin', 'manager', 'viewer')
      or not (read_overrides @> '{"knowledge.read":true}' or read_overrides @> '{"analytics.read":true}'))
  );

create function public.reserve_workspace_team_invitation_with_overrides(
  p_brand_id text, p_actor text, p_email text, p_role text, p_token_hash text,
  p_read_overrides jsonb, p_test_recipient text, p_encrypted_code jsonb
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  invitation_id uuid;
begin
  if p_test_recipient is not null or p_encrypted_code is not null then
    invitation_id := public.queue_workspace_team_invitation_email(
      p_brand_id, p_actor, p_token_hash, null, p_email, p_role, p_test_recipient, p_encrypted_code
    );
  else
    invitation_id := public.reserve_workspace_team_invitation(p_brand_id, p_actor, p_email, p_role, p_token_hash);
  end if;

  if invitation_id is null then return null; end if;

  if p_read_overrides <> '{}'::jsonb and not exists (
    select 1 from public.workspace_team_paid_entitlements(p_brand_id) where custom_permissions
  ) then
    raise exception using errcode = 'PT409', message = 'team_custom_permissions_unavailable';
  end if;

  update public.workspace_team_invitations set read_overrides = p_read_overrides where id = invitation_id;
  return invitation_id;
end;
$$;
revoke all on function public.reserve_workspace_team_invitation_with_overrides(text,text,text,text,text,jsonb,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.reserve_workspace_team_invitation_with_overrides(text,text,text,text,text,jsonb,text,jsonb)
  to service_role;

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
    return null;
  end if;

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
  return invitation.brand_id;
end;
$$;
create or replace function public.replace_workspace_team_invitation(
  p_brand_id text, p_actor text, p_invitation_id uuid, p_token_hash text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  invitation public.workspace_team_invitations%rowtype;
  replacement_id uuid;
begin
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  perform 1 from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  select * into invitation from public.workspace_team_invitations
    where id = p_invitation_id and brand_id = p_brand_id for update;
  if not found or invitation.accepted_at is not null or invitation.revoked_at is not null
     or not public.revoke_workspace_team_invitation(p_brand_id, p_actor, p_invitation_id) then
    return null;
  end if;

  -- Reuse the reservation check. A failure rolls back revocation as well.
  replacement_id := public.reserve_workspace_team_invitation(
    p_brand_id, p_actor, invitation.email, invitation.role, p_token_hash
  );
  if invitation.read_overrides <> '{}'::jsonb then
    if not exists (
      select 1 from public.workspace_team_paid_entitlements(p_brand_id) where custom_permissions
    ) then
      raise exception using errcode = 'PT409', message = 'team_custom_permissions_unavailable';
    end if;
    update public.workspace_team_invitations set read_overrides = invitation.read_overrides
      where id = replacement_id;
  end if;
  return replacement_id;
end;
$$;
create or replace function public.list_workspace_team_pending_invitations(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', invitation.id,
    'email', invitation.email,
    'role', invitation.role,
    'readOverrides', invitation.read_overrides,
    'expiresAt', invitation.expires_at,
    'emailDelivery', outbox.state
  ) order by invitation.created_at, invitation.id), '[]'::jsonb)
  from public.workspace_team_invitations as invitation
  left join public.workspace_invitation_email_outbox outbox on outbox.invitation_id = invitation.id
  where invitation.brand_id = p_brand_id
    and invitation.accepted_at is null and invitation.revoked_at is null
    and invitation.expires_at > statement_timestamp()
  having public.workspace_team_role(p_user_id, p_brand_id) = 'owner';
$$;
