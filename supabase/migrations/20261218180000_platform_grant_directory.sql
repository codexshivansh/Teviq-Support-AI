create function public.list_platform_workspace_grants(p_actor text, p_after uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then coalesce((
    select jsonb_agg(jsonb_build_object(
      'scopeId', entry.id, 'memberId', entry.user_id, 'brandId', entry.brand_id,
      'expiresAt', entry.expires_at
    ) order by entry.id)
    from (
      select id, user_id, brand_id, expires_at
      from public.platform_team_workspace_scopes
      where revoked_at is null and expires_at > now()
        and (p_after is null or id > p_after)
      order by id limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;
revoke all on function public.list_platform_workspace_grants(text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_platform_workspace_grants(text, uuid) to service_role;
