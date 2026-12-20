-- Check current membership and the exact transcript in the same snapshot
-- as the customer-facing handoff projection.
create function public.get_workspace_team_conversation_handoff(
  p_brand_id text,p_channel text,p_customer_id text,p_actor_id text
) returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select jsonb_build_object('paused',handoff.paused,'owner_id',handoff.owner_id,'updated_at',handoff.updated_at)
    from public.conversation_handoffs handoff
    where handoff.brand_id=p_brand_id and handoff.channel=p_channel and handoff.customer_id=p_customer_id
  ),'{"paused":false,"owner_id":null}'::jsonb)
  where public.workspace_team_role(p_actor_id,p_brand_id) in ('owner','admin','manager')
    and exists (
      select 1 from public.chat_logs transcript where transcript.brand_id=p_brand_id
        and transcript.channel=p_channel and transcript.customer_id=p_customer_id
    );
$$;

revoke all on function public.get_workspace_team_conversation_handoff(text,text,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.get_workspace_team_conversation_handoff(text,text,text,text)
  to service_role;
