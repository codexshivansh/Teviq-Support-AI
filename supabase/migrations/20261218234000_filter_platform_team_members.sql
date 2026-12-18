create function public.filter_platform_team_members(
  p_actor text, p_after_user text, p_role text, p_status text, p_user_prefix text
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner' then coalesce((
    select jsonb_agg(jsonb_build_object('userId', member.user_id, 'role', member.role,
      'status', member.status, 'verifiedAt', member.verified_at) order by member.user_id)
    from (
      select user_id, role, status, verified_at
      from public.platform_team_members
      where (p_after_user is null or user_id > p_after_user)
        and (p_role is null or role = p_role)
        and (p_status is null or status = p_status)
        and (p_user_prefix is null or starts_with(user_id, p_user_prefix))
      order by user_id limit 51
    ) member
  ), '[]'::jsonb) end;
$$;
revoke all on function public.filter_platform_team_members(text, text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.filter_platform_team_members(text, text, text, text, text) to service_role;
