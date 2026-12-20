-- Manual order recovery can wait on several provider reads. Recheck current
-- Platform Owner authority at each local write, including after refund lookup.
create function public.attach_verified_wallet_order_as_platform_owner(
  p_recharge uuid,p_order text,p_amount bigint,p_currency text,p_operator text,p_provider_status text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.attach_verified_wallet_order(p_recharge,p_order,p_amount,p_currency,p_operator,p_provider_status);
end;
$$;

create function public.post_verified_wallet_recharge_as_platform_owner(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_amount bigint,p_currency text,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.post_verified_wallet_recharge(p_recharge,p_brand,p_order,p_payment,p_amount,p_currency);
end;
$$;

create function public.close_uncredited_wallet_recharge_refund_as_platform_owner(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross bigint,
  p_refund_ids text[],p_refund_paise bigint[],p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.close_uncredited_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_refund_ids,p_refund_paise
  );
end;
$$;

create function public.mark_wallet_recharge_recovery_review_as_platform_owner(
  p_recharge uuid,p_brand text,p_status text,p_reason text,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  update public.ai_wallet_recharges set review_required=true,review_reason=p_reason,updated_at=clock_timestamp()
    where id=p_recharge and brand_id=p_brand and status=p_status and not review_required;
  return 'review_required';
end;
$$;

revoke all on function public.attach_verified_wallet_order_as_platform_owner(uuid,text,bigint,text,text,text),
  public.post_verified_wallet_recharge_as_platform_owner(uuid,text,text,text,bigint,text,text),
  public.close_uncredited_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text[],bigint[],text),
  public.mark_wallet_recharge_recovery_review_as_platform_owner(uuid,text,text,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.attach_verified_wallet_order_as_platform_owner(uuid,text,bigint,text,text,text),
  public.post_verified_wallet_recharge_as_platform_owner(uuid,text,text,text,bigint,text,text),
  public.close_uncredited_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text[],bigint[],text),
  public.mark_wallet_recharge_recovery_review_as_platform_owner(uuid,text,text,text,text)
  to service_role;
