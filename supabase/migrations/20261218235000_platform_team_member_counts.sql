create function public.read_platform_team_member_counts(p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then (
    select jsonb_build_object(
      'active', count(*) filter (where status = 'active'),
      'suspended', count(*) filter (where status = 'suspended'),
      'removed', count(*) filter (where status = 'removed')
    )
    from public.platform_team_members
  ) end;
$$;
revoke all on function public.read_platform_team_member_counts(text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_platform_team_member_counts(text) to service_role;
