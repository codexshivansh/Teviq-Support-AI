create index workspace_team_reply_activity_idx on public.chat_logs (brand_id, created_at desc)
  where source = 'human_agent' and actor_user_id is not null;
create index workspace_team_handoff_activity_idx
  on public.conversation_handoff_actions (brand_id, created_at desc);

create function public.read_workspace_team_activity_analytics(
  p_brand_id text, p_actor text, p_after_actor text
)
returns jsonb language sql stable security definer set search_path = '' as $$
  with report_window as materialized (
    select statement_timestamp() - interval '720 hours' as start_at, statement_timestamp() as end_at
  ), allowed as materialized (
    select
      public.workspace_team_operational_role(p_actor, p_brand_id) in ('owner', 'admin', 'manager')
      and public.workspace_team_read_allowed(p_brand_id, p_actor, 'analytics.read')
      and exists (
        select from public.workspace_team_paid_entitlements(p_brand_id) where advanced_analytics
      ) as allowed
  ), activity as (
    select actor_user_id as actor_id, count(*) as replies, 0::bigint as assignments, 0::bigint as handoffs
    from public.chat_logs, report_window
    where (select allowed from allowed) and brand_id = p_brand_id and source = 'human_agent'
      and actor_user_id is not null and (p_after_actor is null or actor_user_id > p_after_actor)
      and created_at >= start_at and created_at < end_at
    group by actor_user_id
    union all
    select actor_id, 0::bigint, count(*) filter (where action_kind = 'assignment'),
      count(*) filter (where action_kind = 'handoff')
    from public.conversation_handoff_actions, report_window
    where (select allowed from allowed) and brand_id = p_brand_id
      and (p_after_actor is null or actor_id > p_after_actor)
      and created_at >= start_at and created_at < end_at
    group by actor_id
  ), contributors as (
    select actor_id, sum(replies) as replies, sum(assignments) as assignments, sum(handoffs) as handoffs
    from activity group by actor_id order by actor_id limit 50
  )
  select case when (select allowed from allowed) then jsonb_build_object(
    'startAt', start_at, 'endAt', end_at,
    'contributors', coalesce(
      (select jsonb_agg(jsonb_build_object(
        'actorId', actor_id, 'replies', replies, 'assignments', assignments, 'handoffs', handoffs
      ) order by actor_id) from contributors), '[]'::jsonb
    )
  ) end
  from report_window;
$$;

revoke all on function public.read_workspace_team_activity_analytics(text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_workspace_team_activity_analytics(text,text,text) to service_role;
