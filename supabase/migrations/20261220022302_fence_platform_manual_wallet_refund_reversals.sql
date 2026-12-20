-- The operator can lose Platform Owner authority while verifying evidence
-- with Razorpay. Serialize the final write with Platform membership changes.
create function public.lock_platform_owner_for_wallet_refund(p_operator text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.platform_team_members
  where user_id=p_operator and role='platform_owner' and status='active'
    and verified_at <= clock_timestamp()
  for share;
  return found;
end;
$$;

create function public.record_verified_wallet_refund_as_platform_owner(
  p_recharge uuid,p_order text,p_payment text,p_refund text,p_payment_amount bigint,
  p_refund_amount bigint,p_currency text,p_cumulative_refunded bigint,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.record_verified_wallet_refund(
    p_recharge,p_order,p_payment,p_refund,p_payment_amount,p_refund_amount,p_currency,p_cumulative_refunded
  );
end;
$$;

create function public.reverse_wallet_recharge_refund_as_platform_owner(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross bigint,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.reverse_verified_full_wallet_recharge_refund(p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_operator);
end;
$$;

create function public.recover_wallet_recharge_refund_as_platform_owner(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross bigint,
  p_operator text,p_refund_ids text[],p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.recover_full_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_operator,p_refund_ids,p_refund_paise
  );
end;
$$;

revoke all on function public.lock_platform_owner_for_wallet_refund(text),
  public.record_verified_wallet_refund_as_platform_owner(uuid,text,text,text,bigint,bigint,text,bigint,text),
  public.reverse_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text),
  public.recover_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text,text[],bigint[])
  from public,anon,authenticated,service_role;
grant execute on function public.record_verified_wallet_refund_as_platform_owner(uuid,text,text,text,bigint,bigint,text,bigint,text),
  public.reverse_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text),
  public.recover_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text,text[],bigint[])
  to service_role;
