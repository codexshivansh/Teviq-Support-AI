-- Recover a full refund from server-verified Razorpay evidence if signed
-- deliveries are missing. Existing ledger and dispute rules still apply.
create function public.recover_full_wallet_recharge_refund(
  p_recharge uuid, p_brand text, p_order text, p_payment text, p_currency text, p_gross bigint,
  p_operator text, p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare
  recharge public.ai_wallet_recharges%rowtype;
  refund record;
  state text;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_recharge_refund_operator_invalid';
  end if;
  select * into recharge from public.ai_wallet_recharges where id = p_recharge and brand_id = p_brand for update;
  if not found then return 'not_found'; end if;
  if recharge.status <> 'paid' then return 'review_required'; end if;
  if p_order is null or p_payment is null or p_order is distinct from recharge.provider_order_id
    or p_payment is distinct from recharge.provider_payment_id or p_currency is distinct from recharge.currency
    or p_gross is distinct from recharge.total_paise then
    raise exception 'wallet_recharge_refund_reversal_identity_mismatch';
  end if;
  if recharge.refund_reversed_at is not null then return 'already_reversed'; end if;

  -- A verified full provider refund blocks further prepaid usage while the
  -- individual processed records are incomplete or the refund list is down.
  update public.ai_wallet_recharges set review_required = true, review_reason = 'verified_recharge_full_refund',
    updated_at = clock_timestamp() where id = p_recharge and not review_required;
  if p_refund_ids is null and p_refund_paise is null then return 'incomplete_processed_refunds'; end if;

  if coalesce(cardinality(p_refund_ids), 0) not between 1 and 500
    or cardinality(p_refund_ids) is distinct from cardinality(p_refund_paise)
    or array_ndims(p_refund_ids) is distinct from 1 or array_ndims(p_refund_paise) is distinct from 1
    or cardinality(p_refund_ids) <> (select count(distinct id) from unnest(p_refund_ids) as ids(id))
    or exists (select 1 from unnest(p_refund_ids, p_refund_paise) as evidence(id, paise)
      where coalesce(id, '') !~ '^rfnd_[A-Za-z0-9]+$' or paise is null or paise <= 0 or paise > p_gross)
    or (select sum(paise) from unnest(p_refund_paise) as amounts(paise)) is distinct from p_gross::numeric then
    raise exception 'wallet_recharge_incomplete_recovered_refunds';
  end if;

  for refund in select id, paise from unnest(p_refund_ids, p_refund_paise) as evidence(id, paise) order by id
  loop
    state := public.record_verified_wallet_refund(
      p_recharge,p_order,p_payment,refund.id,p_gross,refund.paise,p_currency,p_gross
    );
    if state not in ('recorded', 'already_recorded') then
      raise exception 'wallet_recharge_refund_write_unconfirmed';
    end if;
  end loop;
  return public.reverse_verified_full_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_operator
  );
end $$;

revoke all on function public.recover_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  from public, anon, authenticated;
grant execute on function public.recover_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  to service_role;
