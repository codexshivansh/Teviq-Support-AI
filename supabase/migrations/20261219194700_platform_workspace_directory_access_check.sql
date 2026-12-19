-- Check cached directory entries without returning workspace records.
-- The audited directory and scoped resource reads remain authoritative.
create function public.revalidate_platform_workspace_directory(p_actor text, p_brand_ids text[])
returns text[] language sql stable security definer set search_path = '' as $$
  select case
    when cardinality(p_brand_ids) between 1 and 50
      and public.platform_team_role(p_actor) is not null
    then array(
      select distinct scopes.brand_id
      from public.platform_team_workspace_scopes scopes
      join public.brands brands on brands.id = scopes.brand_id and brands.is_active is true
      where scopes.user_id = p_actor and scopes.brand_id = any(p_brand_ids)
        and scopes.revoked_at is null
        and scopes.granted_at <= statement_timestamp()
        and scopes.expires_at > statement_timestamp()
      order by scopes.brand_id
    )
  end;
$$;

revoke all on function public.revalidate_platform_workspace_directory(text, text[])
  from public, anon, authenticated, service_role;
grant execute on function public.revalidate_platform_workspace_directory(text, text[]) to service_role;
