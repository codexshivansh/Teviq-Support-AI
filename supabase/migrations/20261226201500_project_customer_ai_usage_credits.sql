-- Keep the prior service-only operations RPC for app rollback. This customer
-- projection uses the same tenant membership guard and exposes settled credits.
create function public.read_customer_workspace_ai_usage(p_brand_id text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with access as materialized (
    select public.workspace_team_read_allowed(p_brand_id, p_actor, 'analytics.read') as allowed,
      (statement_timestamp() at time zone 'Asia/Kolkata')::date as usage_day
  ), settled as (
    select coalesce(sum(e.total_tokens), 0) as units
    from public.ai_usage_events e
    join access a on a.allowed and a.usage_day = e.usage_day
    where e.brand_id = p_brand_id and e.status = 'completed'
      and e.created_at <= statement_timestamp()
  )
  select case when a.allowed then jsonb_build_object(
    'day', a.usage_day,
    'creditsConsumed', public.format_usage_credits(s.units),
    'trialExpiresAt', coalesce(r.expires_at,
      case when l.enabled and l.access_mode = 'trial' then l.ends_at end)
  ) end
  from access a cross join settled s
  left join public.ai_trial_limits l on a.allowed and l.brand_id = p_brand_id
  left join teviq_billing_private.regional_trials r on a.allowed and r.brand_id = p_brand_id
    and exists (select from public.client_workspace_owners o
      where o.brand_id = r.brand_id and o.owner_user_id = r.owner_id);
$$;

revoke all on function public.read_customer_workspace_ai_usage(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_customer_workspace_ai_usage(text, text) to service_role;
