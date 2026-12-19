-- Authorize the current workspace owner in the same snapshot as the existing retention calculation.
-- The subscription actor remains the original payer after an ownership transfer.
create function public.read_workspace_retention_for_owner(p_brand text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.workspace_team_role(p_actor, p_brand) = 'owner'
    then jsonb_build_object('retention', (
      select public.workspace_retention_preview(subscription.brand_id, subscription.owner_user_id)
      from public.billing_subscriptions subscription
      where subscription.brand_id = p_brand
    ))
  end;
$$;

revoke all on function public.read_workspace_retention_for_owner(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_workspace_retention_for_owner(text,text) to service_role;
