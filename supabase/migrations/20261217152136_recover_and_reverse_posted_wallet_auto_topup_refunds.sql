-- Both recovery paths share the full-refund batch validation and evidence
-- writes. The ledger reversal remains an explicit, audited operator action.
create function public.record_recovered_full_wallet_auto_topup_refunds(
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
  return 'recorded';
end $$;

revoke all on function public.record_recovered_full_wallet_auto_topup_refunds(uuid,text,text,text,bigint,text,text[],bigint[])
  from public, anon, authenticated, service_role;

create or replace function public.recover_uncredited_wallet_auto_topup_refund(
  p_id uuid, p_brand text, p_order text, p_payment text, p_total bigint, p_currency text,
  p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare state text;
begin
  state := public.record_recovered_full_wallet_auto_topup_refunds(
    p_id,p_brand,p_order,p_payment,p_total,p_currency,p_refund_ids,p_refund_paise
  );
  if state <> 'recorded' then return state; end if;
  return public.close_verified_uncredited_wallet_auto_topup_refund(p_id,p_brand,p_order,p_payment,p_total,p_currency);
end $$;

create function public.recover_and_reverse_posted_wallet_auto_topup_refund(
  p_id uuid, p_brand text, p_order text, p_payment text, p_currency text,
  p_gross_refunded_paise bigint, p_operator text, p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_auto_topup_reservations%rowtype;
  state text;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_auto_topup_invalid_refund_operator';
  end if;
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict r from public.ai_wallet_auto_topup_reservations where id = p_id and brand_id = p_brand for update;
  if r.completed_at is null then return 'review_required'; end if;
  if p_order is distinct from r.provider_order_id or p_payment is distinct from r.provider_payment_id
    or p_currency is distinct from r.currency or p_gross_refunded_paise is distinct from r.total_paise then
    raise exception 'wallet_auto_topup_refund_reversal_identity_mismatch';
  end if;

  state := public.record_recovered_full_wallet_auto_topup_refunds(
    p_id,p_brand,p_order,p_payment,p_gross_refunded_paise,p_currency,p_refund_ids,p_refund_paise
  );
  if state <> 'recorded' then return state; end if;
  return public.reverse_verified_full_wallet_auto_topup_refund(
    p_id,p_brand,p_order,p_payment,p_currency,p_gross_refunded_paise,p_operator
  );
end $$;
revoke all on function public.recover_and_reverse_posted_wallet_auto_topup_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  from public, anon, authenticated;
grant execute on function public.recover_and_reverse_posted_wallet_auto_topup_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  to service_role;
