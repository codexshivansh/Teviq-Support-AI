alter table public.ai_wallet_recharges
  add column uncredited_refunded_at timestamptz,
  drop constraint ai_wallet_recharges_status_check,
  drop constraint ai_wallet_recharges_check1,
  add constraint ai_wallet_recharges_status_check check (status in ('intent','order_created','paid','review','refunded')),
  add constraint wallet_recharge_payment_state check ((status in ('paid','refunded')) = (provider_payment_id is not null)),
  add constraint wallet_recharge_uncredited_refund_state check (
    (status = 'refunded') = (uncredited_refunded_at is not null)
    and (status <> 'refunded' or (paid_at is null and refund_reversed_at is null and provider_order_id is not null))
  );

-- Share complete provider refund evidence between paid and uncredited checkouts.
create function public.record_wallet_recharge_full_refund_batch(
  p_recharge uuid, p_order text, p_payment text, p_currency text, p_gross bigint,
  p_refund_ids text[], p_refund_paise bigint[]
) returns void language plpgsql set search_path = '' as $$
declare
  refund record;
  state text;
begin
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
end $$;

revoke all on function public.record_wallet_recharge_full_refund_batch(uuid,text,text,text,bigint,text[],bigint[])
  from public, anon, authenticated, service_role;

-- Recover a full refund from server-verified Razorpay evidence if signed
-- deliveries are missing. Existing ledger and dispute rules still apply.
create or replace function public.recover_full_wallet_recharge_refund(
  p_recharge uuid, p_brand text, p_order text, p_payment text, p_currency text, p_gross bigint,
  p_operator text, p_refund_ids text[], p_refund_paise bigint[]
) returns text language plpgsql security definer set search_path = '' as $$
declare
  recharge public.ai_wallet_recharges%rowtype;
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

  perform public.record_wallet_recharge_full_refund_batch(
    p_recharge,p_order,p_payment,p_currency,p_gross,p_refund_ids,p_refund_paise
  );
  return public.reverse_verified_full_wallet_recharge_refund(
    p_recharge,p_brand,p_order,p_payment,p_currency,p_gross,p_operator
  );
end $$;

revoke all on function public.recover_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  from public, anon, authenticated;
grant execute on function public.recover_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text,text[],bigint[])
  to service_role;

create function public.close_uncredited_wallet_recharge_refund(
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

revoke all on function public.close_uncredited_wallet_recharge_refund(uuid,text,text,text,text,bigint,text[],bigint[])
  from public, anon, authenticated;
grant execute on function public.close_uncredited_wallet_recharge_refund(uuid,text,text,text,text,bigint,text[],bigint[])
  to service_role;

create or replace function public.record_verified_wallet_recharge_dispute(
  p_recharge uuid, p_order text, p_payment text, p_dispute text, p_gross bigint, p_amount bigint,
  p_currency text, p_status text, p_phase text, p_deducted bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  evidence public.ai_wallet_recharge_disputes%rowtype;
begin
  select * into r from public.ai_wallet_recharges where id = p_recharge for update;
  if not found or r.status not in ('order_created','paid','refunded') or r.provider_order_id is distinct from p_order
    or (r.provider_payment_id is not null and r.provider_payment_id is distinct from p_payment) then
    return 'not_applicable';
  end if;
  if p_order is null or p_gross is distinct from r.total_paise or p_currency is distinct from r.currency
    or p_amount is null or p_amount <= 0 or p_amount > p_gross
    or (p_deducted is not null and (p_deducted < 0 or p_deducted > p_amount)) then
    raise exception 'wallet_recharge_dispute_evidence_mismatch';
  end if;

  insert into public.ai_wallet_recharge_disputes(provider_dispute_id,recharge_id,provider_payment_id,amount_paise,currency)
    values(p_dispute,p_recharge,p_payment,p_amount,p_currency) on conflict do nothing;
  select * into strict evidence from public.ai_wallet_recharge_disputes where provider_dispute_id = p_dispute;
  if (evidence.recharge_id,evidence.provider_payment_id,evidence.amount_paise,evidence.currency)
    is distinct from (p_recharge,p_payment,p_amount,p_currency) then raise exception 'wallet_recharge_dispute_identity_conflict'; end if;

  insert into public.ai_wallet_recharge_dispute_observations(provider_dispute_id,status,phase,amount_deducted_paise)
    values(p_dispute,p_status,p_phase,p_deducted) on conflict do nothing;
  if not found then return 'already_recorded'; end if;
  if p_status not in ('won','closed') or p_deducted is distinct from 0 then
    update public.ai_wallet_recharges set review_required=true, review_reason='verified_recharge_dispute',
      updated_at=clock_timestamp() where id=p_recharge and not review_required;
  end if;
  return 'recorded';
end $$;
