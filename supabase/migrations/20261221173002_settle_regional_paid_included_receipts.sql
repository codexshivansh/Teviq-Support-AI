-- A terminal proof can release unused included capacity only for the
-- original sealed cycle and exact verified Groq receipt.
create table teviq_billing_private.regional_paid_included_settlements (
  reservation_id uuid primary key references teviq_billing_private.regional_groq_receipts(reservation_id),
  settled_at timestamptz not null check (isfinite(settled_at))
);
alter table teviq_billing_private.regional_paid_included_settlements enable row level security;
revoke all on teviq_billing_private.regional_paid_included_settlements from public,anon,authenticated,service_role;

create or replace function teviq_billing_private.sum_regional_paid_included_commitments(p_cycle_payment_id text)
returns bigint language sql volatile set search_path='' as $$
  select coalesce(sum(case
    when receipt.total_tokens between 0 and admission.maximum_tokens and not receipt.over_ceiling
    then receipt.total_tokens else admission.maximum_tokens end),0)
  from teviq_billing_private.regional_funded_admissions admission
  left join teviq_billing_private.regional_paid_included_settlements settled
    on settled.reservation_id=admission.reservation_id
  left join teviq_billing_private.regional_groq_receipts receipt on receipt.reservation_id=settled.reservation_id
  where admission.funding_mode='paid_included' and admission.paid_cycle_payment_id=p_cycle_payment_id;
$$;

-- Reuse the one-shot dispatch identity and channel fences for both regional
-- modes. Included admission has no paid allocation or paid cap decision.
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
  if included_only then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(
      p_brand,admission.currency,admission.channel
    );
    if public.billing_channel_allowed(p_brand,admission.channel) is distinct from false
      or public.billing_grace_eligible(p_brand,admission.channel) is distinct from false
      or exists (select from public.ai_wallet_reservations
        where brand_id=p_brand and channel=admission.channel and chat_operation_id=admission.reply_operation_id)
      or exists (select from public.ai_usage_events event
        where event.brand_id=p_brand and event.status in ('reserved','unknown')
          and not exists (select from teviq_billing_private.regional_funded_admissions admission
            where admission.reservation_id=event.id))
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
  if not included_only and tokens<>admission.maximum_tokens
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

create function teviq_billing_private.settle_regional_paid_included_usage(
  p_brand text,p_reservation uuid,p_dispatch uuid
) returns text language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  event public.ai_usage_events%rowtype;
  receipt teviq_billing_private.regional_groq_receipts%rowtype;
  settlement_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_dispatch is null
  then return 'settlement_unavailable'; end if;

  -- A finished response belongs to its original cycle even after access ends.
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand and funding_mode='paid_included' for share;
  if not found then return 'settlement_unavailable'; end if;
  select * into event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or (event.channel,event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
    or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=p_reservation)
  then return 'settlement_conflict'; end if;

  perform 1 from teviq_billing_private.regional_groq_dispatches
    where reservation_id=p_reservation and dispatch_id=p_dispatch for share;
  if not found then return 'settlement_unavailable'; end if;
  select * into receipt from teviq_billing_private.regional_groq_receipts where reservation_id=p_reservation for share;
  if not found then return 'recovery_required'; end if;
  if receipt.dispatch_id is distinct from p_dispatch or not exists (
    select from teviq_billing_private.groq_receipt_identities identity
    where identity.reservation_id=p_reservation and identity.funding_rail='regional'
      and (identity.provider_request_id,identity.completion_id)=(receipt.provider_request_id,receipt.completion_id)
  ) then return 'settlement_conflict'; end if;
  if receipt.over_ceiling or receipt.total_tokens>admission.maximum_tokens then return 'over_ceiling'; end if;

  select settled_at into settlement_at from teviq_billing_private.regional_paid_included_settlements
    where reservation_id=p_reservation;
  if found then
    if (event.status,event.completed_at,event.prompt_tokens,event.completion_tokens,event.total_tokens)
      is distinct from ('completed',settlement_at,receipt.prompt_tokens,receipt.completion_tokens,receipt.total_tokens)
    then return 'settlement_conflict'; end if;
    return 'already_settled';
  end if;
  if event.status not in ('reserved','unknown') or (event.status='reserved' and event.completed_at is not null)
    or event.prompt_tokens is not null or event.completion_tokens is not null
    or (event.total_tokens is not null and (event.status<>'unknown' or event.total_tokens<>event.reserved_tokens))
  then return 'settlement_conflict'; end if;

  settlement_at := clock_timestamp();
  insert into teviq_billing_private.regional_paid_included_settlements values (p_reservation,settlement_at);
  update public.ai_usage_events set prompt_tokens=receipt.prompt_tokens,completion_tokens=receipt.completion_tokens,
    total_tokens=receipt.total_tokens,status='completed',completed_at=settlement_at where id=p_reservation;
  return 'settled';
end;
$$;
revoke all on function teviq_billing_private.settle_regional_paid_included_usage(text,uuid,uuid)
  from public,anon,authenticated,service_role;
