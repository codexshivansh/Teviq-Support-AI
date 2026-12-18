-- Assignment managers can see eligible assignees without access to staff
-- administration data, invitations, billing, or permission overrides.
create function public.list_workspace_conversation_assignees(p_brand_id text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.workspace_team_role(p_actor, p_brand_id) in ('owner', 'admin', 'manager')
    then coalesce((
      select jsonb_agg(jsonb_build_object('userId', eligible.user_id, 'role', eligible.role)
        order by eligible.role, eligible.user_id)
      from (
        select owner_user_id as user_id, 'owner' as role
        from public.client_workspace_owners where brand_id = p_brand_id
        union all
        select member.user_id, member.role from public.workspace_team_members member
        where member.brand_id = p_brand_id and member.status = 'active'
          and member.role in ('admin', 'manager', 'agent') and not exists (
            select 1 from public.client_workspace_owners owner
            where owner.brand_id = member.brand_id and owner.owner_user_id = member.user_id
          )
      ) eligible
    ), '[]'::jsonb)
  end;
$$;
revoke all on function public.list_workspace_conversation_assignees(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_workspace_conversation_assignees(text, text) to service_role;
