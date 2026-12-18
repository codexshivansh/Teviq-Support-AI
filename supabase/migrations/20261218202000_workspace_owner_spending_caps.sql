create function public.update_workspace_owner_spending_caps(
  p_brand text, p_actor text, p_daily bigint, p_cycle bigint, p_timezone text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  policy public.ai_spending_policies;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  if not found then return null; end if;

  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then
    return null;
  end if;

  perform public.update_ai_spending_caps(p_brand, p_actor, p_daily, p_cycle, p_timezone);
  select * into strict policy from public.ai_spending_policies where brand_id = p_brand;
  return to_jsonb(policy);
end;
$$;

revoke all on function public.update_workspace_owner_spending_caps(text,text,bigint,bigint,text)
  from public, anon, authenticated, service_role;
grant execute on function public.update_workspace_owner_spending_caps(text,text,bigint,bigint,text)
  to service_role;
