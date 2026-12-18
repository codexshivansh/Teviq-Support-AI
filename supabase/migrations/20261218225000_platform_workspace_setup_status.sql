alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read')
  );

create function public.read_platform_workspace_setup_status(p_actor text, p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  scope public.platform_team_workspace_scopes%rowtype;
  workspace_name text;
  checked_at timestamptz;
  setup_status jsonb;
begin
  select role into actor_role from public.platform_team_members
    where user_id = p_actor and status = 'active' and verified_at <= statement_timestamp()
    for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
    where user_id = p_actor and brand_id = p_brand_id and revoked_at is null
      and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
    order by expires_at desc, id limit 1 for share;
  if not found then return null; end if;

  select brand_name into workspace_name from public.brands
    where id = p_brand_id and is_active is true for share;
  if not found then return null; end if;
  checked_at := clock_timestamp();
  if scope.expires_at <= checked_at then return null; end if;

  select jsonb_build_object(
    'brandId', p_brand_id,
    'name', workspace_name,
    'scopeExpiresAt', scope.expires_at,
    'websiteInstallationConfirmed', exists (
      select from public.workspace_setup_progress where brand_id = p_brand_id and widget_installed_at is not null
    ),
    'whatsappConnected', exists (
      select from public.whatsapp_connections where brand_id = p_brand_id and is_active is true
    ),
    'instagramConnected', exists (
      select from public.instagram_connections where brand_id = p_brand_id and status = 'active'
    )
  ) into setup_status;

  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, actor_role, p_brand_id, scope.id, 'workspace.setup.read', checked_at);

  return setup_status;
end;
$$;

revoke all on function public.read_platform_workspace_setup_status(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_platform_workspace_setup_status(text,text) to service_role;
