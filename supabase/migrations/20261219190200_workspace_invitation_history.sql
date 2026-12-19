alter table public.workspace_team_invitations
  add column replaced_by_id uuid,
  add constraint workspace_team_invitation_replacement_state_check
    check (replaced_by_id is null or (replaced_by_id <> id and revoked_at is not null));

create index workspace_team_invitation_history_idx
  on public.workspace_team_invitations (brand_id, created_at desc, id desc);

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
  if replacement_id is null then
    raise exception using errcode = 'PT409', message = 'invitation_unavailable';
  end if;
  update public.workspace_team_invitations
  set replaced_by_id = replacement_id
  where id = invitation.id;
  return replacement_id;
end;
$$;

-- Read the existing lifecycle facts and omit addressing and delivery credentials.
create function public.list_workspace_team_invitation_history(
  p_actor text, p_brand_id text, p_before_id uuid
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.workspace_team_role(p_actor, p_brand_id) = 'owner'
    and (p_before_id is null or anchor.id is not null) then coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', invite.id, 'role', invite.role,
      'inviterId', invite.inviter_user_id, 'createdAt', invite.created_at, 'expiresAt', invite.expires_at,
      'acceptedAt', invite.accepted_at, 'acceptedBy', invite.accepted_user_id,
      'revokedAt', invite.revoked_at, 'revokedBy', invite.revoked_by,
      'replacedById', invite.replaced_by_id,
      'state', case
        when invite.accepted_at is not null then 'accepted'
        when invite.replaced_by_id is not null then 'replaced'
        when invite.revoked_at is not null then 'revoked'
        when invite.expires_at <= statement_timestamp() then 'expired'
        else 'pending'
      end
    ) order by invite.created_at desc, invite.id desc)
    from (
      select id, role, inviter_user_id, created_at, expires_at, accepted_at,
        accepted_user_id, revoked_at, revoked_by, replaced_by_id
      from public.workspace_team_invitations
      where brand_id = p_brand_id
        and (p_before_id is null or (created_at, id) < (anchor.created_at, anchor.id))
      order by created_at desc, id desc
      limit 51
    ) invite
  ), '[]'::jsonb) end
  from (select 1) request
  left join public.workspace_team_invitations anchor on anchor.id = p_before_id and anchor.brand_id = p_brand_id;
$$;

revoke all on function public.list_workspace_team_invitation_history(text, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_team_invitation_history(text, text, uuid) to service_role;
