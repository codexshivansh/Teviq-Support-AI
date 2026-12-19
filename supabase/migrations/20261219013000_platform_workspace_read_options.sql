create or replace function public.list_platform_workspace_read_restrictions(p_actor text,p_scope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'restricted', coalesce((
      select jsonb_agg(permission order by permission)
      from public.platform_workspace_read_restrictions
      where user_id=scope.user_id and brand_id=scope.brand_id
    ),'[]'::jsonb),
    'eligible', case member.role
      when 'technical_admin' then '["inbox_review"]'::jsonb
      when 'cofounder_admin' then '["onboarding","subscription_support"]'::jsonb
      when 'operations_manager' then '["onboarding","subscription_support"]'::jsonb
      else '[]'::jsonb
    end
  )
  from public.platform_team_workspace_scopes scope
  cross join lateral (select public.platform_team_role(scope.user_id) as role) member
  where scope.id=p_scope_id and scope.revoked_at is null
    and scope.granted_at <= statement_timestamp() and scope.expires_at > statement_timestamp()
    and member.role is not null and member.role <> 'platform_owner'
    and public.platform_team_role(p_actor)='platform_owner';
$$;
