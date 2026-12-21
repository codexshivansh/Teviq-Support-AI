-- Finalize one already-dispatched regional prepaid request from its exact
-- durable provider receipt. This is a private ledger operation, not a worker,
-- admission check, manual amount entry or provider action.
create function teviq_billing_private.settle_regional_groq_usage(
  p_brand text,p_reservation uuid,p_dispatch uuid
) returns text language plpgsql volatile set search_path=''
as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  event public.ai_usage_events%rowtype;
  receipt teviq_billing_private.regional_groq_receipts%rowtype;
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
  digest text;
  held numeric := 0;
  remaining integer;
  used integer;
  replay boolean;
  outcome text;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_brand is null or p_brand='teviq' or p_reservation is null or p_dispatch is null
  then return 'settlement_unavailable'; end if;

  -- Admission and the shared safety counter take this advisory lock first.
  -- Workspace state may have changed after dispatch. Verified usage already
  -- incurred remains settleable without a current inference entitlement.
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand for share;
  if not found then return 'settlement_unavailable'; end if;

  select * into event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or (event.channel,event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
  then return 'settlement_conflict'; end if;

  -- The recorder holds the dispatch lock until both receipt and global
  -- identity have committed. No receipt after that lock means outcome unknown.
  perform 1 from teviq_billing_private.regional_groq_dispatches
    where reservation_id=p_reservation and dispatch_id=p_dispatch for share;
  if not found then return 'settlement_unavailable'; end if;
  select * into receipt from teviq_billing_private.regional_groq_receipts
    where reservation_id=p_reservation for share;
  if not found then return 'recovery_required'; end if;
  if receipt.dispatch_id is distinct from p_dispatch or not exists (
    select from teviq_billing_private.groq_receipt_identities identity
    where identity.reservation_id=p_reservation and identity.funding_rail='regional'
      and (identity.provider_request_id,identity.completion_id)=(receipt.provider_request_id,receipt.completion_id)
  ) then return 'settlement_conflict'; end if;
  if receipt.over_ceiling or receipt.total_tokens>admission.maximum_tokens
  then return 'over_ceiling'; end if;

  digest := encode(sha256(convert_to(jsonb_build_array(
    'regional-groq-settlement-v1',p_brand,p_reservation,p_dispatch,admission.currency,
    receipt.provider_request_id,receipt.completion_id,receipt.prompt_tokens,receipt.completion_tokens,
    receipt.total_tokens,receipt.response_model,receipt.cached_prompt_tokens
  )::text,'UTF8')),'hex');
  replay := event.status='completed';
  if replay then
    if event.completed_at is null or (event.prompt_tokens,event.completion_tokens,event.total_tokens)
      is distinct from (receipt.prompt_tokens,receipt.completion_tokens,receipt.total_tokens)
    then return 'settlement_conflict'; end if;
  elsif event.status not in ('reserved','unknown') or event.prompt_tokens is not null or event.completion_tokens is not null
    or (event.total_tokens is not null and (event.status<>'unknown' or event.total_tokens<>event.reserved_tokens))
  then return 'settlement_conflict'; end if;

  -- Lock and check the complete allocation before writing any part of it.
  -- Exact later replays do not reopen credits or reverse newer adjustments.
  remaining := receipt.total_tokens;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    if replay then
      perform 1 from teviq_billing_private.regional_prepaid_orders
        where id=allocation.order_id and brand_id=p_brand and currency=admission.currency for update;
      if not found then return 'settlement_conflict'; end if;
    elsif teviq_billing_private.lock_regional_prepaid_funding_lot(
        p_brand,admission.currency,allocation.order_id) is null
    then return 'lot_review_required'; end if;

    used := least(remaining,allocation.held_tokens);
    if replay then
      if allocation.finalized_at is null or (allocation.actual_tokens,allocation.outcome_evidence_sha256)
        is distinct from (used::bigint,digest)
      then return 'settlement_conflict'; end if;
    elsif allocation.finalized_at is not null then
      return 'settlement_conflict';
    end if;
    held := held+allocation.held_tokens;
    remaining := remaining-used;
  end loop;
  if held<>admission.maximum_tokens or remaining<>0 then return 'settlement_conflict'; end if;
  if replay then return 'already_settled'; end if;

  remaining := receipt.total_tokens;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    used := least(remaining,allocation.held_tokens);
    outcome := teviq_billing_private.finalize_regional_prepaid_tokens(
      p_brand,admission.currency,p_reservation,allocation.order_id,used,digest
    );
    if outcome is distinct from (case when used=0 then 'released' else 'settled' end)
    then raise exception 'Regional receipt allocation changed during settlement'; end if;
    remaining := remaining-used;
  end loop;

  update public.ai_usage_events set prompt_tokens=receipt.prompt_tokens,completion_tokens=receipt.completion_tokens,
    total_tokens=receipt.total_tokens,status='completed',completed_at=clock_timestamp() where id=p_reservation;
  return 'settled';
end;
$$;

revoke all on function teviq_billing_private.settle_regional_groq_usage(text,uuid,uuid)
  from public,anon,authenticated,service_role;
