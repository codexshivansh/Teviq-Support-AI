-- A trusted worker can start only while both reserved daily windows are still open.
create or replace function teviq_billing_private.claim_regional_groq_dispatch(p_brand text,p_reservation uuid,p_worker uuid)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  usage_event public.ai_usage_events%rowtype;
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
  dispatch teviq_billing_private.regional_groq_dispatches%rowtype;
  billing jsonb;
  execution jsonb;
  safety jsonb;
  cap jsonb;
  daily_calls bigint;
  daily_tokens numeric;
  tokens numeric := 0;
  observed_at timestamptz;
  dispatch_before_at timestamptz;
  cap_timezone text;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_reservation is null or p_worker is null
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  -- Match admission's shared budget lock before taking any workspace lock.
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found then return jsonb_build_object('status','dispatch_unavailable'); end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand for share;
  if not found then return jsonb_build_object('status','dispatch_unavailable'); end if;
  select * into dispatch from teviq_billing_private.regional_groq_dispatches where reservation_id=p_reservation;
  if found then
    return jsonb_build_object('status',case when dispatch.worker_id=p_worker then 'recover_only' else 'dispatch_unavailable' end);
  end if;

  billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,admission.channel);
  if billing is null or (billing->>'contractRequestId',billing->>'paidCyclePaymentId',billing->>'signedRenewalDigest')
    is distinct from (admission.contract_request_id::text,admission.paid_cycle_payment_id,admission.signed_renewal_digest)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
    p_brand,admission.channel,admission.inbox_id,p_worker,admission.reply_operation_id
  );
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    p_brand,admission.currency,admission.contract_request_id,admission.paid_cycle_payment_id
  );
  if execution is null or safety is null then return jsonb_build_object('status','dispatch_unavailable'); end if;
  cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(
    p_brand,admission.contract_request_id,admission.currency,admission.usage_price_version
  );
  if cap is null or (cap->>'requestId')::uuid is distinct from admission.cap_policy_request_id
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  select * into usage_event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or usage_event.status<>'reserved' or
    (usage_event.channel,usage_event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
    or exists (select from teviq_billing_private.groq_receipt_identities where reservation_id=p_reservation)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    if allocation.finalized_at is not null or teviq_billing_private.lock_regional_prepaid_funding_lot(
      p_brand,admission.currency,allocation.order_id) is null
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
    tokens := tokens+allocation.held_tokens;
  end loop;
  if tokens<>admission.maximum_tokens then return jsonb_build_object('status','dispatch_unavailable'); end if;

  -- The sealed reservation already contributes one call and its held tokens.
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=usage_event.usage_day;
  if daily_calls>(safety->>'maxCallsPerDay')::integer
    or daily_tokens>(safety->>'maxTokensPerDay')::integer
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

  observed_at := clock_timestamp();
  if cap->>'dailyCapSubminor' is not null then cap_timezone := cap->>'businessTimezone'; end if;
  dispatch_before_at := least(
    admission.execution_before,
    (billing->>'evidenceBefore')::timestamptz,
    (execution->>'executionBefore')::timestamptz,
    (usage_event.usage_day+1)::timestamp at time zone 'Asia/Kolkata',
    (((admission.admitted_at at time zone cap_timezone)::date+1)::timestamp at time zone cap_timezone)
  );
  if dispatch_before_at<=observed_at or (observed_at at time zone 'Asia/Kolkata')::date<>usage_event.usage_day
    or (observed_at at time zone cap_timezone)::date<>(admission.admitted_at at time zone cap_timezone)::date
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  insert into teviq_billing_private.regional_groq_dispatches
    (reservation_id,worker_id,claimed_at,dispatch_before)
  values (p_reservation,p_worker,observed_at,dispatch_before_at) returning * into dispatch;
  return jsonb_build_object('status','claimed','dispatchId',dispatch.dispatch_id,'dispatchBefore',dispatch.dispatch_before);
end;
$$;
