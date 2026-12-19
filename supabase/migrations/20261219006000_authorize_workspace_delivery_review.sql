-- Serialize Team review resolution with the workspace membership lifecycle.
create function public.resolve_workspace_channel_message(
  p_id bigint, p_brand_id text, p_actor_id text, p_reason text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
begin
  perform 1 from public.brands where id = p_brand_id for update;
  actor_role := public.workspace_team_role(p_actor_id, p_brand_id);
  if actor_role is null or actor_role not in ('owner', 'admin', 'manager') then
    return 'denied';
  end if;

  if public.review_channel_message(p_id, p_brand_id, p_actor_id, 'resolve', p_reason) then
    return 'resolved';
  end if;
  return 'state_changed';
end;
$$;

revoke all on function public.resolve_workspace_channel_message(bigint, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.resolve_workspace_channel_message(bigint, text, text, text)
  to service_role;
