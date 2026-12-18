create index workspace_team_invitation_issued_idx
  on public.workspace_team_invitations(brand_id, created_at);

create or replace function public.reserve_workspace_team_invitation(
  p_brand_id text, p_actor text, p_email text, p_role text, p_token_hash text
)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  invitation_id uuid;
  action_at timestamptz;
  paid_through timestamptz;
  capacity integer;
begin
  -- Check authority again after locking. Take locks in billing order.
  if public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  select paid_until into paid_through
  from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return null;
  end if;

  action_at := clock_timestamp();
  select seat_limit into capacity from public.workspace_team_paid_entitlements(p_brand_id);
  if capacity is null or paid_through is null or paid_through <= action_at then
    raise exception using errcode = 'PT409', message = 'team_paid_cycle_required';
  end if;

  if exists (
    select 1 from public.workspace_team_invitations
    where brand_id = p_brand_id and email = p_email
      and accepted_at is null and revoked_at is null and expires_at > action_at
  ) then
    raise exception using errcode = 'PT409', message = 'team_invitation_exists';
  end if;

  if public.workspace_team_seats_claimed(p_brand_id, p_actor, action_at) >= capacity then
    raise exception using errcode = 'PT409', message = 'team_seat_limit_reached';
  end if;

  if exists (
    select 1 from public.workspace_team_invitations
    where brand_id = p_brand_id and created_at >= action_at - interval '1 hour'
    offset 19 limit 1
  ) then
    raise exception using errcode = 'PT429', message = 'team_invitation_rate_limited';
  end if;

  insert into public.workspace_team_invitations
    (brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at)
  values (p_brand_id, p_actor, p_email, p_role, p_token_hash, action_at, action_at + interval '48 hours')
  returning id into invitation_id;
  return invitation_id;
end;
$$;
