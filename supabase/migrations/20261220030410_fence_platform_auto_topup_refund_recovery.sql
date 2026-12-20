-- Provider evidence can arrive after a Platform Owner loses access.
-- Keep the authority check and the financial write in the same transaction.
create function public.reverse_wallet_auto_topup_refund_as_platform_owner(
  p_id uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross_refunded_paise bigint,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.reverse_verified_full_wallet_auto_topup_refund(
    p_id,p_brand,p_order,p_payment,p_currency,p_gross_refunded_paise,p_operator
  );
end;
$$;

create function public.recover_posted_wallet_auto_topup_refund_as_platform_owner(
  p_id uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross_refunded_paise bigint,
  p_operator text,p_refund_ids text[],p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator)
  then return 'platform_owner_required'; end if;
  return public.recover_and_reverse_posted_wallet_auto_topup_refund(
    p_id,p_brand,p_order,p_payment,p_currency,p_gross_refunded_paise,p_operator,p_refund_ids,p_refund_paise
  );
end;
$$;

revoke all on function public.reverse_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text),
  public.recover_posted_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text,text[],bigint[])
  from public,anon,authenticated,service_role;
grant execute on function public.reverse_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text),
  public.recover_posted_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text,text[],bigint[])
  to service_role;
