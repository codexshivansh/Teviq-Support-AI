create or replace function public.list_platform_team_audit(
  p_actor text, p_before_at timestamptz, p_before_id uuid
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner'
      and (p_before_at is null) = (p_before_id is null) then coalesce((
    select jsonb_agg(entry.details || jsonb_build_object('eventId', entry.id, 'occurredAt', entry.event_at)
      order by entry.event_at desc, entry.id desc)
    from (
      (select id, occurred_at as event_at, jsonb_build_object(
         'action', 'platform.member.updated', 'actorId', actor_user_id, 'memberId', member_user_id,
         'previousRole', previous_role, 'newRole', new_role,
         'previousStatus', previous_status, 'newStatus', new_status
       ) as details
       from public.platform_team_member_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      union all
      (select id, accessed_at as event_at, jsonb_build_object(
         'action', action, 'actorId', actor_user_id, 'actorRole', actor_role,
         'brandId', brand_id, 'scopeId', scope_id
       ) || case when permission is null then '{}'::jsonb
         else jsonb_build_object('permission',permission,'memberId',(
           select scope.user_id from public.platform_team_workspace_scopes scope
           where scope.id=access.scope_id and scope.brand_id=access.brand_id
         )) end as details
       from public.platform_team_workspace_access_audit access
       where p_before_at is null or (accessed_at, id) < (p_before_at, p_before_id)
       order by accessed_at desc, id desc limit 50)
      union all
      (select id, occurred_at as event_at, jsonb_build_object(
        'action', action, 'actorId', actor_user_id, 'invitationId', invitation_id
       ) as details
       from public.platform_team_invitation_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      order by event_at desc, id desc limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;
