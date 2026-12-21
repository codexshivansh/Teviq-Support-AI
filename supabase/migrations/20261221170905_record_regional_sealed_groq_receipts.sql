-- The exact sealed admission can claim one private transport attempt.
create table teviq_billing_private.regional_groq_dispatches (
  reservation_id uuid primary key references teviq_billing_private.regional_funded_admissions(reservation_id),
  dispatch_id uuid not null unique default gen_random_uuid(),
  worker_id uuid not null,
  claimed_at timestamptz not null check (isfinite(claimed_at)),
  dispatch_before timestamptz not null check (isfinite(dispatch_before) and dispatch_before>claimed_at),
  unique (reservation_id,dispatch_id)
);
create table teviq_billing_private.regional_groq_receipts (
  reservation_id uuid primary key references teviq_billing_private.groq_receipt_identities(reservation_id),
  dispatch_id uuid not null,
  provider_request_id text not null check (provider_request_id ~ '^(req|rq)_[A-Za-z0-9_-]{6,100}$'),
  completion_id text not null check (completion_id ~ '^chatcmpl-[A-Za-z0-9_-]{6,100}$'),
  prompt_tokens integer not null check (prompt_tokens>=0),
  completion_tokens integer not null check (completion_tokens>=0),
  total_tokens integer not null check (total_tokens=prompt_tokens::bigint+completion_tokens),
  response_model text check (response_model ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$'),
  cached_prompt_tokens integer check (cached_prompt_tokens between 0 and prompt_tokens),
  over_ceiling boolean not null,
  recorded_at timestamptz not null default clock_timestamp(),
  foreign key (reservation_id,dispatch_id)
    references teviq_billing_private.regional_groq_dispatches(reservation_id,dispatch_id)
);
alter table teviq_billing_private.regional_groq_dispatches enable row level security;
alter table teviq_billing_private.regional_groq_receipts enable row level security;
revoke all on teviq_billing_private.regional_groq_dispatches,teviq_billing_private.regional_groq_receipts
  from public,anon,authenticated,service_role;

-- A future trusted worker must receive an initial claim before sending any
-- request and enforce the returned deadline. Ambiguous claims cannot dispatch.
create function teviq_billing_private.claim_regional_groq_dispatch(p_brand text,p_reservation uuid,p_worker uuid)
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
  dispatch_before_at := least(admission.execution_before,(billing->>'evidenceBefore')::timestamptz,
    (execution->>'executionBefore')::timestamptz);
  if cap->>'dailyCapSubminor' is not null then cap_timezone := cap->>'businessTimezone'; end if;
  if dispatch_before_at<=observed_at or (observed_at at time zone 'Asia/Kolkata')::date<>usage_event.usage_day
    or (observed_at at time zone cap_timezone)::date<>(admission.admitted_at at time zone cap_timezone)::date
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
  insert into teviq_billing_private.regional_groq_dispatches
    (reservation_id,worker_id,claimed_at,dispatch_before)
  values (p_reservation,p_worker,observed_at,dispatch_before_at) returning * into dispatch;
  return jsonb_build_object('status','claimed','dispatchId',dispatch.dispatch_id,'dispatchBefore',dispatch.dispatch_before);
end;
$$;

-- Accept only complete verified transport evidence from the worker that owns
-- the durable dispatch. Late observations are evidence for that same attempt.
create function teviq_billing_private.record_regional_groq_receipt(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer
) returns text language plpgsql volatile set search_path='' as $$
declare
  ceiling integer;
  existing teviq_billing_private.regional_groq_receipts%rowtype;
begin
  select admission.maximum_tokens into ceiling
    from teviq_billing_private.regional_groq_dispatches dispatch
    join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=dispatch.reservation_id
    where dispatch.reservation_id=p_reservation and dispatch.dispatch_id=p_dispatch and dispatch.worker_id=p_worker
      and admission.brand_id=p_brand for update of dispatch;
  if not found then return 'dispatch_unavailable'; end if;
  if p_http_status is distinct from 200 or p_request is null or p_completion_id is null
    or p_prompt is null or p_completion is null or p_total is null
  then return 'recovery_required'; end if;
  if p_request !~ '^(req|rq)_[A-Za-z0-9_-]{6,100}$' or p_completion_id !~ '^chatcmpl-[A-Za-z0-9_-]{6,100}$'
    or p_prompt<0 or p_completion<0 or p_total<>p_prompt::bigint+p_completion
    or (p_model is not null and p_model !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$')
    or (p_cached is not null and p_cached not between 0 and p_prompt)
  then return 'invalid_receipt'; end if;

  select * into existing from teviq_billing_private.regional_groq_receipts where reservation_id=p_reservation;
  if found then
    if (existing.dispatch_id,existing.provider_request_id,existing.completion_id,existing.prompt_tokens,
        existing.completion_tokens,existing.total_tokens,existing.response_model,existing.cached_prompt_tokens)
      is distinct from (p_dispatch,p_request,p_completion_id,p_prompt,p_completion,p_total,p_model,p_cached)
    then return 'receipt_conflict'; end if;
    return case when existing.over_ceiling then 'over_ceiling' else 'already_recorded' end;
  end if;

  insert into teviq_billing_private.groq_receipt_identities
    (reservation_id,funding_rail,provider_request_id,completion_id)
  values (p_reservation,'regional',p_request,p_completion_id) on conflict do nothing;
  if not found then return 'receipt_conflict'; end if;
  insert into teviq_billing_private.regional_groq_receipts
    (reservation_id,dispatch_id,provider_request_id,completion_id,prompt_tokens,completion_tokens,total_tokens,
      response_model,cached_prompt_tokens,over_ceiling)
  values (p_reservation,p_dispatch,p_request,p_completion_id,p_prompt,p_completion,p_total,p_model,p_cached,p_total>ceiling);
  return case when p_total>ceiling then 'over_ceiling' else 'recorded' end;
end;
$$;

revoke all on function teviq_billing_private.claim_regional_groq_dispatch(text,uuid,uuid),
  teviq_billing_private.record_regional_groq_receipt(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer)
  from public,anon,authenticated,service_role;
