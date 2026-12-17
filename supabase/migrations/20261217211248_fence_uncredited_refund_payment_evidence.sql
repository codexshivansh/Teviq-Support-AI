-- A later provider snapshot cannot clear refund evidence for a different payment.
create or replace function public.close_uncredited_wallet_recharge_refund(
  p_recharge uuid, p_brand text, p_order text, p_payment text, p_currency text, p_gross bigint,
  p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare
  recharge public.ai_wallet_recharges%rowtype;
begin
  select * into recharge from public.ai_wallet_recharges where id = p_recharge and brand_id = p_brand for update;
  if not found then return 'not_found'; end if;
  if recharge.status not in ('order_created', 'paid', 'refunded') then return 'review_required'; end if;
  if p_order is null or p_order is distinct from recharge.provider_order_id
    or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$'
    or (recharge.provider_payment_id is not null and recharge.provider_payment_id is distinct from p_payment)
    or p_currency is distinct from recharge.currency or p_gross is distinct from recharge.total_paise then
    raise exception 'wallet_recharge_uncredited_refund_identity_mismatch';
  end if;
  if recharge.status = 'refunded' or recharge.refund_reversed_at is not null then return 'already_closed'; end if;

  -- Bind the review to the locked recharge before fetching the provider's
  -- refund list. The hold also covers a capture that posted during read-back.
  update public.ai_wallet_recharges set review_required = true,
    review_reason = case when recharge.status = 'paid' then 'verified_recharge_full_refund' else 'uncredited_refund_pending' end,
    updated_at = clock_timestamp() where id = p_recharge and not review_required;
  if exists (select 1 from public.ai_wallet_refund_events
    where recharge_id = p_recharge and provider_payment_id is distinct from p_payment) then
    update public.ai_wallet_recharges set review_reason = 'wallet_refund_payment_conflict',
      updated_at = clock_timestamp() where id = p_recharge and review_reason in
        ('processed_refund_webhook','uncredited_refund_pending','verified_recharge_full_refund','captured_payment_mismatch_or_refund');
    return 'review_required';
  end if;
  if p_refund_ids is null and p_refund_paise is null then return 'incomplete_processed_refunds'; end if;

  perform public.record_wallet_recharge_full_refund_batch(
    p_recharge,p_order,p_payment,p_currency,p_gross,p_refund_ids,p_refund_paise
  );
  -- If a capture won the lock, retain the refund evidence and the paid wallet
  -- hold. The existing operator reversal owns any posted principal.
  if recharge.status = 'paid' then return 'review_required'; end if;
  if exists (select 1 from public.ai_wallet_recharge_disputes where recharge_id = p_recharge)
    or exists (select 1 from public.ai_credit_ledger where brand_id = p_brand and reference = 'recharge:' || p_recharge) then
    return 'review_required';
  end if;

  update public.ai_wallet_recharges set status = 'refunded', provider_payment_id = p_payment,
    uncredited_refunded_at = clock_timestamp(), review_required = false, review_reason = null,
    updated_at = clock_timestamp() where id = p_recharge;
  return 'closed';
end $$;


create or replace function public.reverse_verified_full_wallet_recharge_refund(
  p_recharge uuid, p_brand text, p_order text, p_payment text, p_currency text, p_gross bigint, p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  original public.ai_credit_ledger%rowtype;
  principal bigint;
  available bigint;
  refunded numeric;
  reversal_id uuid;
  applied timestamptz;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_recharge_refund_operator_invalid';
  end if;
  select * into r from public.ai_wallet_recharges where id = p_recharge and brand_id = p_brand for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'paid' then return 'review_required'; end if;
  if p_order is null or p_payment is null or p_order is distinct from r.provider_order_id
    or p_payment is distinct from r.provider_payment_id or p_currency is distinct from r.currency
    or p_gross is distinct from r.total_paise then raise exception 'wallet_recharge_refund_reversal_identity_mismatch'; end if;
  if r.refund_reversed_at is not null then return 'already_reversed'; end if;
  if not r.review_required then return 'review_required'; end if;
  if exists (select 1 from public.ai_wallet_refund_events
    where recharge_id = p_recharge and provider_payment_id is distinct from p_payment) then
    return 'review_required';
  end if;
  if exists (select 1 from public.ai_wallet_recharge_disputes where recharge_id=p_recharge) then
    return 'dispute_requires_review';
  end if;
  select coalesce(sum(amount_paise),0) into refunded from public.ai_wallet_refund_events
    where recharge_id=p_recharge and provider_payment_id=p_payment and currency=p_currency;
  if refunded <> r.total_paise then return 'incomplete_processed_refunds'; end if;

  select available_subpaise into strict available from public.ai_credit_accounts where brand_id=p_brand for update;
  select * into strict original from public.ai_credit_ledger where brand_id=p_brand and reference='recharge:'||p_recharge;
  principal := r.net_paise * 10000;
  if original.entry_type <> 'deposit' or original.amount_subpaise <> principal then
    raise exception 'wallet_recharge_refund_reversal_deposit_mismatch';
  end if;
  if available < principal then return 'insufficient_available_credit'; end if;

  reversal_id := gen_random_uuid();
  applied := clock_timestamp();
  insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
    values(reversal_id,p_brand,'refund',-principal,'recharge-refund:'||p_recharge);
  update public.ai_credit_accounts set available_subpaise=available-principal where brand_id=p_brand;
  insert into public.ai_wallet_recharge_refund_reversals
    (recharge_id,original_credit_id,reversal_credit_id,operator_user_id,currency,gross_refunded_paise,principal_subpaise,applied_at)
    values(p_recharge,original.id,reversal_id,p_operator,p_currency,p_gross,principal,applied);
  update public.ai_wallet_recharges set refund_reversed_at=applied, review_required=false, review_reason=null,
    updated_at=applied where id=p_recharge;
  return 'reversed';
end $$;
