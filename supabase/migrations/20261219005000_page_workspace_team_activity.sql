-- The cursor is an event ID from the signed-in recipient's own activity.
create function public.page_workspace_team_activity(p_user_id text, p_after text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with boundary as (
    select occurred_at, event_id
    from public.workspace_team_activity_events(p_user_id)
    where event_id = p_after
  ), candidates as (
    select event.*
    from public.workspace_team_activity_events(p_user_id) event
    where p_after is null or exists (
      select 1 from boundary
      where event.occurred_at < boundary.occurred_at
        or (event.occurred_at = boundary.occurred_at and event.event_id > boundary.event_id)
    )
    order by event.occurred_at desc, event.event_id
    limit 51
  ), page as (
    select * from candidates order by occurred_at desc, event_id limit 50
  )
  select case when p_after is not null and not exists (select 1 from boundary) then null
    else jsonb_build_object(
      'activity', coalesce(jsonb_agg(jsonb_build_object(
        'id', event.event_id, 'workspaceName', brand.brand_name, 'occurredAt', event.occurred_at,
        'kind', event.kind, 'role', event.role, 'status', event.member_status,
        'permission', event.permission, 'allowed', event.allowed, 'read', receipt.read_at is not null
      ) order by event.occurred_at desc, event.event_id), '[]'::jsonb),
      'next', case when (select count(*) from candidates) = 51 then
        (select event_id from page order by occurred_at asc, event_id desc limit 1)
      end
    ) end
  from page event
  join public.brands brand on brand.id = event.brand_id
  left join public.workspace_team_activity_reads receipt
    on receipt.event_id = event.event_id and receipt.recipient_user_id = p_user_id;
$$;
revoke all on function public.page_workspace_team_activity(text, text) from public, anon, authenticated, service_role;
grant execute on function public.page_workspace_team_activity(text, text) to service_role;
