create or replace function public.list_workspace_team_pending_invitations(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', invitation.id,
    'email', invitation.email,
    'role', invitation.role,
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
