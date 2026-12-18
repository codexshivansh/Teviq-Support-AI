create function public.reserve_workspace_owner_recharge(
  p_brand text, p_actor text, p_recharge uuid, p_net bigint, p_tax bigint, p_total bigint
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  recharge public.ai_wallet_recharges%rowtype;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand for update;
  if not found then return null; end if;

  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then
    return null;
  end if;

  if subscription.paid_until is null or (
    subscription.paid_until <= clock_timestamp()
    and not coalesce(public.billing_grace_eligible(p_brand, 'widget'), false)
    and not coalesce(public.billing_grace_eligible(p_brand, 'whatsapp'), false)
    and not coalesce(public.billing_grace_eligible(p_brand, 'instagram'), false)
  ) then
    return jsonb_build_object('outcome', 'paid_subscription_required');
  end if;

  select * into recharge from public.ai_wallet_recharges
    where brand_id = p_brand and status in ('intent', 'order_created') for update;
  if found then
    return jsonb_build_object('outcome', 'existing', 'recharge', to_jsonb(recharge));
  end if;

  insert into public.ai_wallet_recharges (id, brand_id, owner_user_id, net_paise, tax_paise, total_paise)
    values (p_recharge, p_brand, p_actor, p_net, p_tax, p_total);
  return jsonb_build_object('outcome', 'reserved');
end;
$$;

revoke all on function public.reserve_workspace_owner_recharge(text,text,uuid,bigint,bigint,bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.reserve_workspace_owner_recharge(text,text,uuid,bigint,bigint,bigint)
  to service_role;
