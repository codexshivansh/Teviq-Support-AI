-- Refresh only the deadlines of workspace directory entries the caller already knows.
create function public.refresh_platform_workspace_grant_expiry(p_actor text, p_brand_ids text[])
returns jsonb language sql stable security definer set search_path = '' as $$
  select case
    when cardinality(p_brand_ids) between 1 and 50 and public.platform_team_role(p_actor) is not null
    then (
      select coalesce(jsonb_agg(jsonb_build_object(
        'brandId', grants.brand_id, 'expiresAt', grants.expires_at
      ) order by grants.brand_id), '[]'::jsonb)
      from (
        select scopes.brand_id, max(scopes.expires_at) as expires_at
        from public.platform_team_workspace_scopes scopes
        join public.brands brands on brands.id = scopes.brand_id and brands.is_active is true
        where scopes.user_id = p_actor and scopes.brand_id = any(p_brand_ids)
          and scopes.revoked_at is null
          and scopes.granted_at <= statement_timestamp()
          and scopes.expires_at > statement_timestamp()
        group by scopes.brand_id
      ) grants
    )
  end;
$$;

revoke all on function public.refresh_platform_workspace_grant_expiry(text, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.refresh_platform_workspace_grant_expiry(text, text[]) to service_role;

create or replace function public.revalidate_platform_workspace_directory(p_actor text, p_brand_ids text[])
returns text[] language sql stable security definer set search_path = '' as $$
  with snapshot as materialized (
    select public.refresh_platform_workspace_grant_expiry(p_actor, p_brand_ids) as grants
  )
  select case when grants is not null then array(
    select item->>'brandId' from jsonb_array_elements(grants) item order by item->>'brandId'
  ) end
  from snapshot;
$$;
