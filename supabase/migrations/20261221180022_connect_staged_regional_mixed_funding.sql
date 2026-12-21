-- The exact signed active-paid rail can use included capacity and a capped prepaid shortfall.
-- Verified grace continues through its separate prepaid-only transaction.
create or replace function teviq_billing_private.claim_regional_groq_dispatch(p_brand text,p_reservation uuid,p_worker uuid)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  usage_event public.ai_usage_events%rowtype;
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
  dispatch teviq_billing_private.regional_groq_dispatches%rowtype;
  billing jsonb;
  included_only boolean;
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

  included_only := admission.funding_mode='paid_included';
  if admission.funding_mode in ('paid_included','paid_included_prepaid') then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(
      p_brand,admission.currency,admission.channel
    );
    if public.billing_channel_allowed(p_brand,admission.channel) is distinct from false
      or public.billing_grace_eligible(p_brand,admission.channel) is distinct from false
      or exists (select from public.ai_wallet_reservations
        where brand_id=p_brand and channel=admission.channel and chat_operation_id=admission.reply_operation_id)
      or exists (select from public.ai_usage_events event
        where event.brand_id=p_brand and event.status in ('reserved','unknown')
          and not exists (select from teviq_billing_private.regional_funded_admissions sealed
            where sealed.reservation_id=event.id))
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
  elsif admission.funding_mode='prepaid_grace' then
    billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,admission.channel);
  else
    return jsonb_build_object('status','dispatch_unavailable');
  end if;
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
  if not included_only then
    cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(
      p_brand,admission.contract_request_id,admission.currency,admission.usage_price_version
    );
    if cap is null or (cap->>'requestId')::uuid is distinct from admission.cap_policy_request_id
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
  end if;

  select * into usage_event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or usage_event.status<>'reserved' or
    (usage_event.channel,usage_event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
    or exists (select from teviq_billing_private.groq_receipt_identities where reservation_id=p_reservation)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    if included_only or allocation.finalized_at is not null or teviq_billing_private.lock_regional_prepaid_funding_lot(
      p_brand,admission.currency,allocation.order_id) is null
    then return jsonb_build_object('status','dispatch_unavailable'); end if;
    tokens := tokens+allocation.held_tokens;
  end loop;
  if not included_only and tokens<>admission.maximum_tokens-coalesce(admission.included_hold_tokens,0)
  then return jsonb_build_object('status','dispatch_unavailable'); end if;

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

create or replace function public.begin_staged_regional_meta_call(
  p_brand text,p_channel text,p_inbox bigint,p_worker uuid,p_operation uuid,
  p_model text,p_reserved_tokens integer,p_global_daily_max integer
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  scope jsonb;
  paid jsonb;
  grace jsonb;
  currency text;
  outcome text;
  claim jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_operation is null
    or p_channel is null or p_channel not in ('whatsapp','instagram')
  then return jsonb_build_object('status','routing_unavailable'); end if;
  perform pg_advisory_xact_lock(71224701);
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled' or scope->>'brandId' is distinct from p_brand
    or scope->>'currency' is null or scope->>'currency' not in ('INR','USD') or scope->>'contractRequestId' is null
  then return jsonb_build_object('status','routing_unavailable'); end if;
  currency := scope->>'currency';

  -- Replays recover the durable operation. They never resume an ambiguous
  -- first dispatch, including after a transition from paid to grace.
  if exists (select from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_operation or inbox_id=p_inbox or reply_operation_id=p_operation)
  then return jsonb_build_object('status','recover_only'); end if;

  begin
    paid := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,currency,p_channel);
    grace := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,currency,p_channel);
    if paid->>'contractRequestId'=scope->>'contractRequestId' and grace is null then
      outcome := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(p_operation,p_brand,currency,p_channel,
        p_model,p_reserved_tokens,p_global_daily_max,p_inbox,p_worker,p_operation);
    elsif grace->>'contractRequestId'=scope->>'contractRequestId' and paid is null then
      outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(p_operation,p_brand,currency,p_channel,
        p_model,p_reserved_tokens,p_global_daily_max,p_inbox,p_worker,p_operation);
    else
      return jsonb_build_object('status','routing_unavailable');
    end if;
    if outcome is distinct from 'reserved' then return jsonb_build_object('status',outcome); end if;
    claim := teviq_billing_private.claim_regional_groq_dispatch(p_brand,p_operation,p_worker);
    if claim->>'status' is distinct from 'claimed'
    then raise exception using errcode='TRQ01',message='regional dispatch refused'; end if;
  exception when sqlstate 'TRQ01' then
    return jsonb_build_object('status','dispatch_unavailable');
  end;
  return claim || jsonb_build_object('reservationId',p_operation);
end;
$$;

create or replace function public.finalize_staged_regional_meta_call(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  funding_mode text;
  recorded text;
  settled text;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'settlement_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  select admission.funding_mode into funding_mode from teviq_billing_private.regional_funded_admissions admission
    where admission.reservation_id=p_reservation and admission.brand_id=p_brand;
  if not found or teviq_billing_private.read_regional_meta_runtime_scope(p_brand) is null
  then return 'settlement_unavailable'; end if;

  if p_reply is null then
    recorded := teviq_billing_private.record_regional_groq_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  else
    recorded := teviq_billing_private.record_regional_groq_meta_reply_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached,p_reply);
  end if;
  if recorded not in ('recorded','already_recorded','reply_proof_unavailable') then return recorded; end if;
  if funding_mode='paid_included' then
    settled := teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_reservation,p_dispatch);
  elsif funding_mode='paid_included_prepaid' then
    settled := teviq_billing_private.settle_regional_paid_split_usage(p_brand,p_reservation,p_dispatch);
  elsif funding_mode='prepaid_grace' then
    settled := teviq_billing_private.settle_regional_groq_usage(p_brand,p_reservation,p_dispatch);
  else
    return 'settlement_unavailable';
  end if;
  return case when recorded='reply_proof_unavailable' then recorded else settled end;
end;
$$;

create or replace function teviq_billing_private.lock_settled_regional_meta_reply(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_status text
) returns timestamptz language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  proof teviq_billing_private.regional_meta_reply_proofs%rowtype;
  event public.channel_message_inbox%rowtype;
  billing jsonb;
  execution jsonb;
  terminal text;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_status is null
    or p_status not in ('processing','ready') or p_worker is null then return null; end if;

  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return null; end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand for share;
  if not found then return null; end if;

  if admission.funding_mode='prepaid_grace' then
    billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,admission.channel);
    if billing->>'signedRenewalDigest' is distinct from admission.signed_renewal_digest then return null; end if;
  elsif admission.funding_mode in ('paid_included','paid_included_prepaid') then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(
      p_brand,admission.currency,admission.channel
    );
  else
    return null;
  end if;
  if billing is null or (billing->>'contractRequestId',billing->>'paidCyclePaymentId')
    is distinct from (admission.contract_request_id::text,admission.paid_cycle_payment_id)
  then return null; end if;

  select * into event from public.channel_message_inbox
    where id=admission.inbox_id and brand_id=p_brand and channel=admission.channel
      and reply_operation_id=admission.reply_operation_id and worker_id=p_worker and status=p_status
      and regional_reservation_id=p_reservation
      and platform_retry_scope_id is null and provider_message_id is null for update;
  if not found then return null; end if;
  execution := teviq_billing_private.lock_regional_meta_execution_phase(
    p_brand,admission.channel,event.id,p_worker,admission.reply_operation_id,p_status
  );
  if execution is null then return null; end if;

  select * into proof from teviq_billing_private.regional_meta_reply_proofs
    where reservation_id=p_reservation and inbox_id=event.id and dispatch_id=p_dispatch for update;
  if not found or proof.send_claimed_at is not null then return null; end if;
  if p_status='processing' then
    if proof.published_at is not null or not exists (
      select from teviq_billing_private.regional_groq_dispatches
      where reservation_id=p_reservation and dispatch_id=p_dispatch and worker_id=p_worker
    ) then return null; end if;
  elsif proof.published_at is null or proof.reply_sha256 is distinct from sha256(convert_to(event.reply,'UTF8')) then
    return null;
  end if;

  perform 1 from public.ai_usage_events where id=p_reservation and brand_id=p_brand
    and status='completed' and completed_at is not null for update;
  if not found then return null; end if;

  if admission.funding_mode='prepaid_grace' then
    terminal := teviq_billing_private.settle_regional_groq_usage(p_brand,p_reservation,p_dispatch);
  elsif admission.funding_mode='paid_included_prepaid' then
    terminal := teviq_billing_private.settle_regional_paid_split_usage(p_brand,p_reservation,p_dispatch);
  else
    -- The paid settlement routine can write a missing terminal row only for
    -- reserved or unknown usage. Completed usage requires its exact proof.
    terminal := teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_reservation,p_dispatch);
  end if;
  if terminal is distinct from 'already_settled' then return null; end if;
  return least((billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz);
end;
$$;
