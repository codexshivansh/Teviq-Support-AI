create or replace function public.list_workspace_team_conversation_rows(
  p_brand_id text, p_actor text, p_since timestamptz, p_channel text, p_scope text, p_limit integer
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when access.role in ('owner', 'admin', 'manager', 'agent')
      and (p_scope in ('all', 'mine', 'unassigned') or (
        access.role in ('owner', 'admin', 'manager')
        and p_scope ~ '^member:[A-Za-z0-9_-]{1,200}$'
        and public.workspace_team_role(substr(p_scope, 8), p_brand_id) in ('owner', 'admin', 'manager', 'agent')
      ))
    then coalesce((
      select jsonb_agg(to_jsonb(rows) order by rows.created_at desc, rows.id desc)
      from (
        select log.id, log.customer_id, log.message, log.reply, log.detected_intent,
          log.escalated, log.created_at, log.is_fallback, log.channel, log.source,
          log.provider_message_id, log.actor_user_id, handoff.assigned_user_id
        from public.chat_logs as log
        left join public.conversation_handoffs as handoff
          on handoff.brand_id = log.brand_id and handoff.channel = log.channel
          and handoff.customer_id = log.customer_id
        where log.brand_id = p_brand_id
          and (p_since is null or log.created_at >= p_since)
          and (p_channel is null or log.channel = p_channel)
          and (access.role <> 'agent' or handoff.assigned_user_id = p_actor)
          and (p_scope <> 'mine' or handoff.assigned_user_id = p_actor)
          and (p_scope <> 'unassigned' or handoff.assigned_user_id is null)
          and (p_scope not like 'member:%' or handoff.assigned_user_id = substr(p_scope, 8))
        order by log.created_at desc, log.id desc
        limit greatest(1, least(coalesce(p_limit, 1000), 1000))
      ) rows
    ), '[]'::jsonb)
  end
  from (select public.workspace_team_role(p_actor, p_brand_id) as role) access;
$$;
