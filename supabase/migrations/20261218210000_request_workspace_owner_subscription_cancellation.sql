create function public.request_workspace_owner_subscription_cancellation(p_brand text, p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  billing_actor text;
begin
  select owner_user_id into billing_actor from public.billing_subscriptions
    where brand_id = p_brand for update;
  if not found then return null; end if;

  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then
    return null;
  end if;

  return public.request_subscription_cancellation(p_brand, billing_actor);
end;
$$;

revoke all on function public.request_workspace_owner_subscription_cancellation(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.request_workspace_owner_subscription_cancellation(text,text)
  to service_role;
