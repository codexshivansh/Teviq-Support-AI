create function public.confirm_workspace_team_setup(p_brand_id text, p_flag text, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand_id for update;
  perform 1 from public.brands where id = p_brand_id for update;
  actor_role := public.workspace_team_operational_role(p_actor, p_brand_id);
  if actor_role is distinct from 'owner' and
     not coalesce(actor_role = 'admin' and p_flag = 'playground', false) then
    return null;
  end if;
  return to_jsonb(public.confirm_workspace_setup(p_brand_id, p_flag));
end;
$$;
revoke all on function public.confirm_workspace_team_setup(text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.confirm_workspace_team_setup(text, text, text) to service_role;
