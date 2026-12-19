-- Keep the cached report's authorization heartbeat and full report on one predicate.
create function public.workspace_team_activity_analytics_allowed(p_brand_id text, p_actor text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select coalesce(
    public.workspace_team_operational_role(p_actor, p_brand_id) in ('owner', 'admin', 'manager')
    and public.workspace_team_read_allowed(p_brand_id, p_actor, 'analytics.read')
    and exists (
      select from public.workspace_team_paid_entitlements(p_brand_id) where advanced_analytics
    ),
    false
  );
$$;

revoke all on function public.workspace_team_activity_analytics_allowed(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_team_activity_analytics_allowed(text, text) to service_role;

create or replace function public.read_workspace_team_activity_analytics(
  p_brand_id text, p_actor text, p_after_actor text
)
returns jsonb language sql stable security definer set search_path = '' as $$
  with report_window as materialized (
    select statement_timestamp() - interval '720 hours' as start_at, statement_timestamp() as end_at
  ), allowed as materialized (
    select public.workspace_team_activity_analytics_allowed(p_brand_id, p_actor) as allowed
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


-- Shared usage polls return a consistent daily aggregate without transferring
-- individual events or computing internal provider prices.
create function public.read_workspace_team_ai_usage(p_brand_id text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with access as materialized (
    select public.workspace_team_read_allowed(p_brand_id, p_actor, 'analytics.read') as allowed,
      (statement_timestamp() at time zone 'Asia/Kolkata')::date as usage_day
  ), totals as (
    select count(*) as calls, coalesce(sum(coalesce(e.total_tokens, e.reserved_tokens)), 0) as tokens
    from public.ai_usage_events e join access a on a.allowed and a.usage_day = e.usage_day
    where e.brand_id = p_brand_id and e.created_at <= statement_timestamp()
  )
  select case when a.allowed then jsonb_build_object(
    'day', a.usage_day, 'calls', t.calls, 'tokens', t.tokens,
    'remainingCalls', case when l.enabled and not l.no_cap then greatest(0, l.max_calls_per_day - t.calls) end,
    'remainingTokens', case when l.enabled and not l.no_cap then greatest(0, l.max_tokens_per_day - t.tokens) end,
    'trial', case when l.brand_id is not null then jsonb_build_object(
      'enabled', l.enabled, 'no_cap', l.no_cap, 'access_mode', l.access_mode,
      'max_calls_per_day', l.max_calls_per_day, 'max_tokens_per_day', l.max_tokens_per_day
    ) end
  ) end
  from access a cross join totals t left join public.ai_trial_limits l on l.brand_id = p_brand_id;
$$;

revoke all on function public.read_workspace_team_ai_usage(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_workspace_team_ai_usage(text, text) to service_role;
