create or replace function public.set_workspace_team_conversation_handoff(
  p_brand_id text, p_channel text, p_customer_id text, p_actor_id text, p_paused boolean, p_manual_reply boolean default false
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  result jsonb;
begin
  -- Serialize authorization with membership changes before mutating the handoff.
  perform 1 from public.brands where id = p_brand_id for update;
  actor_role := public.workspace_team_role(p_actor_id, p_brand_id);
  if actor_role is null then
    return null;
  end if;
  if actor_role not in ('owner', 'admin', 'manager') and not (
    actor_role = 'agent' and p_manual_reply is true and p_paused is true and exists (
      select 1 from public.conversation_handoffs
      where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id
        and assigned_user_id = p_actor_id
    )
  ) then
    return null;
  end if;

  -- Keep the matched transcript row present until the handoff and audit commit.
  perform 1 from public.chat_logs
    where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id
    limit 1 for key share;
  if not found then return null; end if;

  perform public.set_conversation_handoff(p_brand_id, p_channel, p_customer_id, p_actor_id, p_paused);
  select jsonb_build_object('paused', paused, 'owner_id', owner_id, 'updated_at', updated_at)
  into result from public.conversation_handoffs
  where brand_id = p_brand_id and channel = p_channel and customer_id = p_customer_id;
  return result;
end;
$$;
revoke all on function public.set_workspace_team_conversation_handoff(text, text, text, text, boolean, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_workspace_team_conversation_handoff(text, text, text, text, boolean, boolean)
  to service_role;
