-- The recovery worker supplies a complete processed refund set from the
-- exact paid order and its independently verified original UPI payment.
-- Reuse the same evidence and lifecycle locks as the signed webhook.
create function public.recover_uncredited_wallet_auto_topup_refund(
  p_id uuid, p_brand text, p_order text, p_payment text, p_total bigint, p_currency text,
  p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare
  refund record;
  state text;
begin
  if p_total is null or p_total <= 0 or coalesce(cardinality(p_refund_ids), 0) not between 1 and 500
    or cardinality(p_refund_ids) is distinct from cardinality(p_refund_paise)
    or array_ndims(p_refund_ids) <> 1 or array_ndims(p_refund_paise) <> 1
    or cardinality(p_refund_ids) <> (select count(distinct x) from unnest(p_refund_ids) x)
    or exists (select 1 from unnest(p_refund_ids, p_refund_paise) as r(id, paise)
      where coalesce(id,'') !~ '^rfnd_[A-Za-z0-9]+$' or paise is null or paise <= 0 or paise > p_total)
    or (select sum(x) from unnest(p_refund_paise) x) is distinct from p_total::numeric
    then raise exception 'wallet_auto_topup_incomplete_recovered_refunds'; end if;

  for refund in select id, paise from unnest(p_refund_ids, p_refund_paise) as r(id, paise)
    order by id
  loop
    state := public.record_verified_wallet_auto_topup_adjustment(
      p_id, p_brand, p_order, p_payment, p_total, p_currency, refund.id, 'refund', refund.paise, p_total,
      null, null, null
    );
    if state not in ('recorded', 'already_recorded') then return 'review_required'; end if;
  end loop;
  return public.close_verified_uncredited_wallet_auto_topup_refund(p_id,p_brand,p_order,p_payment,p_total,p_currency);
end $$;

revoke all on function public.recover_uncredited_wallet_auto_topup_refund(uuid,text,text,text,bigint,text,text[],bigint[])
  from public, anon, authenticated;
grant execute on function public.recover_uncredited_wallet_auto_topup_refund(uuid,text,text,text,bigint,text,text[],bigint[])
  to service_role;
