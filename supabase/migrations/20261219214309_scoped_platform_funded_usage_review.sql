alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.financial_summary.read','workspace.wallet_ledger.read',
      'workspace.funded_usage_review.read','workspace.assistant_settings.read','workspace.assistant_settings.updated',
      'workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance','assistant_settings'))
      or (action not in ('workspace.permission.restricted','workspace.permission.restored') and permission is null)
    )
  );

create function public.read_platform_funded_usage_review(
  p_actor text, p_brand_id text, p_after_at timestamptz, p_after_id uuid
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  observed_at timestamptz;
  reservations jsonb;
begin
  if (p_after_at is null) <> (p_after_id is null) then return null; end if;

  perform 1 from public.platform_team_members
  where user_id = p_actor and status = 'active' and role = 'platform_owner' and verified_at <= statement_timestamp()
  for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
  where user_id = p_actor and brand_id = p_brand_id and revoked_at is null
    and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
  order by expires_at desc, id limit 1 for share;
  if not found then return null; end if;

  perform 1 from public.brands where id = p_brand_id and is_active is true for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if scope.expires_at <= observed_at then return null; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', reservation.id,
    'createdAt', reservation.created_at,
    'channel', reservation.channel,
    'status', reservation.status,
    'maximumTokens', reservation.max_tokens,
    'includedTokensHeld', reservation.included_reserved,
    'prepaidSubpaiseHeld', reservation.credit_reserved_subpaise::text,
    'receipt', case when receipt.reservation_id is not null then jsonb_build_object(
      'requestId', receipt.provider_request_id,
      'completionId', receipt.completion_id,
      'httpStatus', receipt.http_status,
      'recordedTokens', receipt.total_tokens
    ) end
  ) order by reservation.created_at, reservation.id), '[]'::jsonb) into reservations
  from (
    select id, created_at, channel, status, max_tokens, included_reserved, credit_reserved_subpaise
    from public.ai_wallet_reservations
    where brand_id = p_brand_id and status in ('reserved', 'unknown')
      and created_at < observed_at - interval '5 minutes'
      and (p_after_at is null or (created_at, id) > (p_after_at, p_after_id))
    order by created_at, id limit 21
  ) reservation
  left join public.ai_groq_request_receipts receipt on receipt.reservation_id = reservation.id;

  if scope.expires_at <= clock_timestamp() then return null; end if;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, 'platform_owner', p_brand_id, scope.id, 'workspace.funded_usage_review.read', observed_at);
  return reservations;
end;
$$;

revoke all on function public.read_platform_funded_usage_review(text, text, timestamptz, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.read_platform_funded_usage_review(text, text, timestamptz, uuid) to service_role;
