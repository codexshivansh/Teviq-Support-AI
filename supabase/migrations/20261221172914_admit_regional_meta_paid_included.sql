-- One regional owner for each inbox, reply operation and usage event. In
-- paid_included mode maximum_tokens seals a whole hold on the signed cycle.
alter table teviq_billing_private.regional_funded_admissions
  add column funding_mode text not null default 'prepaid_grace',
  alter column signed_renewal_digest drop not null,
  add constraint regional_funded_admission_mode_check check (
    (funding_mode='prepaid_grace' and signed_renewal_digest is not null)
    or (funding_mode='paid_included' and signed_renewal_digest is null and cap_policy_request_id is null)
  );

create index regional_funded_admissions_paid_included_cycle_idx
  on teviq_billing_private.regional_funded_admissions(paid_cycle_payment_id)
  where funding_mode='paid_included';

-- The caller holds the shared budget and signed workspace/cycle locks.
create function teviq_billing_private.sum_regional_paid_included_commitments(p_cycle_payment_id text)
returns bigint language sql stable set search_path='' as $$
  select coalesce(sum(maximum_tokens),0)
  from teviq_billing_private.regional_funded_admissions
  where paid_cycle_payment_id=p_cycle_payment_id and funding_mode='paid_included'
$$;

create function teviq_billing_private.admit_regional_meta_paid_included(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid
) returns text language plpgsql volatile set search_path='' as $$
declare
  prior record;
  billing jsonb;
  execution jsonb;
  safety jsonb;
  cycle_payment_id text;
  contract_request_id uuid;
  observed_at timestamptz;
  finish_before timestamptz;
  safety_day date;
  daily_calls bigint;
  daily_tokens numeric;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_inbox is null or p_worker is null or p_operation is null
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('whatsapp','instagram')
    or p_model is null or p_model !~ '^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$'
    or p_max_tokens is null or p_max_tokens<=0 or p_global_daily_max is null or p_global_daily_max<=0
  then return 'invalid_admission'; end if;

  perform pg_advisory_xact_lock(71224701);
  select admission.*,event.model,event.brand_id as usage_brand into prior
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on event.id=admission.reservation_id
    where admission.reservation_id=p_reservation or admission.inbox_id=p_inbox
      or admission.reply_operation_id=p_operation
    order by (admission.reservation_id=p_reservation) desc limit 1;
  if found then
    if (prior.funding_mode,prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,
        prior.currency,prior.inbox_id,prior.reply_operation_id,prior.maximum_tokens) is not distinct from
      ('paid_included',p_reservation,p_brand,p_brand,p_channel,p_model,p_currency,p_inbox,p_operation,p_max_tokens)
    then return 'recover_only'; end if;
    return 'admission_conflict';
  end if;

  if exists (select from public.ai_usage_events where id=p_reservation)
    or exists (select from public.ai_wallet_reservations where id=p_reservation
      or (brand_id=p_brand and channel=p_channel and chat_operation_id=p_operation))
  then return 'admission_conflict'; end if;

  billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,p_currency,p_channel);
  if billing is null then return 'paid_ineligible'; end if;

  -- Own only an exclusively regional workspace under its current lock.
  -- An unattributed pending legacy event cannot be shown disjoint from the inbox.
  if public.billing_channel_allowed(p_brand,p_channel) is distinct from false
    or public.billing_grace_eligible(p_brand,p_channel) is distinct from false
    or exists (select from public.ai_usage_events event
      where event.brand_id=p_brand and event.status in ('reserved','unknown')
        and not exists (select from teviq_billing_private.regional_funded_admissions admission
          where admission.reservation_id=event.id))
  then return 'funding_history_requires_review'; end if;

  execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
    p_brand,p_channel,p_inbox,p_worker,p_operation
  );
  if execution is null then return 'execution_ineligible'; end if;
  cycle_payment_id := billing->>'paidCyclePaymentId';
  contract_request_id := (billing->>'contractRequestId')::uuid;
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(p_brand,p_currency,contract_request_id,cycle_payment_id);
  if safety is null then return 'access_disabled'; end if;

  observed_at := clock_timestamp();
  safety_day := (observed_at at time zone 'Asia/Kolkata')::date;
  finish_before := least(
    (billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz,
    (safety_day+1)::timestamp at time zone 'Asia/Kolkata'
  );
  if finish_before<=observed_at then return 'admission_deadline_passed'; end if;
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=safety_day;
  if daily_calls>=(safety->>'maxCallsPerDay')::integer
    or daily_tokens+p_max_tokens>(safety->>'maxTokensPerDay')::integer
  then return 'brand_limit'; end if;
  select coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_tokens from public.ai_usage_events event where event.usage_day=safety_day
    and not (event.brand_id='teviq' and exists (
      select from public.ai_trial_limits where brand_id='teviq' and access_mode='internal'
    ));
  if daily_tokens+p_max_tokens>p_global_daily_max then return 'global_limit'; end if;

  if teviq_billing_private.sum_regional_paid_included_commitments(cycle_payment_id)+p_max_tokens
    >(billing->>'includedAllowanceTokens')::bigint then return 'insufficient_included_tokens'; end if;

  observed_at := clock_timestamp();
  if finish_before<=observed_at then return 'admission_deadline_passed'; end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  values(p_reservation,p_brand,safety_day,p_channel,p_model,p_max_tokens,observed_at);
  insert into teviq_billing_private.regional_funded_admissions(
    reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,
    inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,
    admitted_at,execution_before,funding_mode
  ) values (
    p_reservation,p_brand,p_currency,p_channel,contract_request_id,cycle_payment_id,p_inbox,p_operation,
    case p_currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end,
    case p_currency when 'INR' then 20000 else 399 end,p_max_tokens,observed_at,finish_before,'paid_included'
  );
  return 'reserved';
end;
$$;

revoke all on function teviq_billing_private.sum_regional_paid_included_commitments(text),
  teviq_billing_private.admit_regional_meta_paid_included(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid)
from public,anon,authenticated,service_role;

-- Preserve grace and lot behavior with explicit exclusions for paid holds.
create or replace function teviq_billing_private.admit_regional_meta_prepaid_grace(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid
) returns text language plpgsql volatile set search_path = ''
as $$
declare
  prior record;
  billing jsonb;
  execution jsonb;
  cap jsonb;
  safety jsonb;
  paid_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  price_version text;
  token_rate integer;
  observed_at timestamptz;
  finish_before timestamptz;
  safety_day date;
  owner_day date;
  cap_timezone text;
  owner_day_start timestamptz;
  owner_day_end timestamptz;
  day_spent numeric;
  cycle_spent numeric;
  request_cost numeric;
  daily_calls bigint;
  daily_tokens numeric;
  lot_id uuid;
  principal bigint;
  takes bigint;
  remaining bigint;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_inbox is null or p_worker is null or p_operation is null
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('whatsapp','instagram')
    or p_model is null or p_model !~ '^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$'
    or p_max_tokens is null or p_max_tokens<=0 or p_global_daily_max is null or p_global_daily_max<=0
  then return 'invalid_admission'; end if;

  -- Maintain the legacy shared token budget lock before the workspace lock.
  perform pg_advisory_xact_lock(71224701);
  select admission.*,event.model,event.brand_id as usage_brand into prior
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on event.id=admission.reservation_id
    where admission.reservation_id=p_reservation or admission.inbox_id=p_inbox
      or admission.reply_operation_id=p_operation
    order by (admission.reservation_id=p_reservation) desc limit 1;
  if found then
    if prior.funding_mode='prepaid_grace' and (prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,prior.currency,
        prior.inbox_id,prior.reply_operation_id,prior.maximum_tokens) is not distinct from
      (p_reservation,p_brand,p_brand,p_channel,p_model,p_currency,p_inbox,p_operation,p_max_tokens)
    then return 'recover_only'; end if;
    return 'admission_conflict';
  end if;
  if exists (select from public.ai_usage_events where id=p_reservation)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
  then return 'admission_conflict'; end if;

  billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,p_currency,p_channel);
  if billing is null then return 'grace_ineligible'; end if;
  execution := teviq_billing_private.resolve_regional_meta_execution_evidence(
    p_brand,p_channel,p_inbox,p_worker,p_operation
  );
  if execution is null then return 'execution_ineligible'; end if;
  finish_before := least((billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz);
  select * into strict paid_cycle from teviq_billing_private.regional_paid_cycles
    where payment_id=billing->>'paidCyclePaymentId';
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    p_brand,p_currency,(billing->>'contractRequestId')::uuid,paid_cycle.payment_id
  );
  if safety is null then return 'access_disabled'; end if;

  price_version := case p_currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  token_rate := case p_currency when 'INR' then 20000 else 399 end;
  cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(
    p_brand,(billing->>'contractRequestId')::uuid,p_currency,price_version
  );
  if cap is null or coalesce(cap->>'status','') not in ('configured','disabled','unconfigured') then return 'cap_policy_unavailable'; end if;

  observed_at := clock_timestamp();
  if finish_before<=observed_at then return 'admission_deadline_passed'; end if;
  safety_day := (observed_at at time zone 'Asia/Kolkata')::date;
  select count(*),coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_calls,daily_tokens from public.ai_usage_events event
    where event.brand_id=p_brand and event.usage_day=safety_day;
  if daily_calls>=(safety->>'maxCallsPerDay')::integer
    or daily_tokens+p_max_tokens>(safety->>'maxTokensPerDay')::integer
  then return 'brand_limit'; end if;
  select coalesce(sum(coalesce(event.total_tokens,event.reserved_tokens)),0)
    into daily_tokens from public.ai_usage_events event where event.usage_day=safety_day
    and not (event.brand_id='teviq' and exists (
      select from public.ai_trial_limits where brand_id='teviq' and access_mode='internal'
    ));
  if daily_tokens+p_max_tokens>p_global_daily_max then return 'global_limit'; end if;

  -- An unparented allocation cannot be assigned to a currency accounting
  -- period. A coexisting legacy reservation also needs a reviewed bridge.
  if exists (
    select from teviq_billing_private.regional_prepaid_allocations allocation
    join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
    left join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=allocation.reservation_id
    where issued.brand_id=p_brand and (admission.reservation_id is null or
      (admission.brand_id,admission.currency) is distinct from (issued.brand_id,issued.currency))
  ) or exists (select from public.ai_wallet_reservations where brand_id=p_brand)
  then return 'funding_history_requires_review'; end if;

  if cap->>'dailyCapSubminor' is not null then cap_timezone := cap->>'businessTimezone'; end if;
  owner_day := (observed_at at time zone cap_timezone)::date;
  owner_day_start := owner_day::timestamp at time zone cap_timezone;
  owner_day_end := (owner_day+1)::timestamp at time zone cap_timezone;
  select coalesce(sum(coalesce(allocation.actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.admitted_at>=owner_day_start and admission.admitted_at<owner_day_end),0),
    coalesce(sum(coalesce(allocation.actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.paid_cycle_payment_id=paid_cycle.payment_id),0)
    into day_spent,cycle_spent
    from teviq_billing_private.regional_funded_admissions admission
    join teviq_billing_private.regional_prepaid_allocations allocation on allocation.reservation_id=admission.reservation_id
    where admission.brand_id=p_brand and admission.currency=p_currency
      and (admission.paid_cycle_payment_id=paid_cycle.payment_id or
        (admission.admitted_at>=owner_day_start and admission.admitted_at<owner_day_end));
  request_cost := p_max_tokens::numeric*token_rate;
  if day_spent+request_cost>(cap->>'dailyCapSubminor')::bigint then return 'daily_spending_cap'; end if;
  if cycle_spent+request_cost>(cap->>'cycleCapSubminor')::bigint then return 'cycle_spending_cap'; end if;

  -- Preserve the daily event on success only. Any expected denial after the
  -- first write rolls back every allocated lot with the event.
  begin
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(p_reservation,p_brand,safety_day,p_channel,p_model,p_max_tokens,observed_at);
    remaining := p_max_tokens;
    for lot_id in
      select issued.id from teviq_billing_private.regional_prepaid_orders issued
      join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
      where issued.brand_id=p_brand and issued.currency=p_currency
      order by issued.id
    loop
      principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,lot_id);
      if principal is null then continue; end if;
      select least(remaining,principal-coalesce(sum(coalesce(allocation.actual_tokens,allocation.held_tokens)),0))::bigint
        into takes from teviq_billing_private.regional_prepaid_allocations allocation
        where allocation.order_id=lot_id;
      if takes<=0 then continue; end if;
      if teviq_billing_private.hold_regional_prepaid_tokens(p_brand,p_currency,p_reservation,lot_id,takes)
        is distinct from 'held'
      then raise exception 'Unexpected regional prepaid allocation result'; end if;
      remaining := remaining-takes;
      exit when remaining=0;
    end loop;
    if remaining<>0 then raise exception using errcode='TRP01',message='insufficient_prepaid_tokens'; end if;

    observed_at := clock_timestamp();
    if observed_at>=finish_before or (observed_at at time zone 'Asia/Kolkata')::date<>safety_day
      or (cap_timezone is not null and (observed_at at time zone cap_timezone)::date<>owner_day)
    then raise exception using errcode='TRP01',message='admission_deadline_passed'; end if;
    insert into teviq_billing_private.regional_funded_admissions(
      reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,signed_renewal_digest,
      cap_policy_request_id,inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,
      admitted_at,execution_before
    ) values (
      p_reservation,p_brand,p_currency,p_channel,(billing->>'contractRequestId')::uuid,paid_cycle.payment_id,
      billing->>'signedRenewalDigest',(cap->>'requestId')::uuid,p_inbox,p_operation,price_version,token_rate,p_max_tokens,
      observed_at,finish_before
    );
    return 'reserved';
  exception when sqlstate 'TRP01' then
    return sqlerrm;
  end;
end;
$$;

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
  if not found or admission.funding_mode<>'prepaid_grace'
  then return jsonb_build_object('status','dispatch_unavailable'); end if;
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

create or replace function teviq_billing_private.settle_regional_groq_usage(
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
  if not found or admission.funding_mode<>'prepaid_grace' then return 'settlement_unavailable'; end if;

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

create or replace function teviq_billing_private.hold_regional_prepaid_tokens(
  p_brand text, p_currency text, p_reservation uuid, p_order uuid, p_tokens bigint
) returns text language plpgsql volatile set search_path = ''
as $$
declare
  usage_event public.ai_usage_events%rowtype;
  existing teviq_billing_private.regional_prepaid_allocations%rowtype;
  principal bigint;
begin
  if current_setting('transaction_isolation') <> 'read committed'
    or p_tokens is null or p_tokens <= 0 or p_brand = 'teviq'
  then return 'unavailable'; end if;

  select * into usage_event from public.ai_usage_events
  where id=p_reservation and brand_id=p_brand for update;
  if not found or exists (select from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and funding_mode='paid_included')
  then return 'unavailable'; end if;

  select allocation.* into existing
  from teviq_billing_private.regional_prepaid_allocations allocation
  join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
  where allocation.reservation_id=p_reservation and allocation.order_id=p_order
    and issued.brand_id=p_brand and issued.currency=p_currency;
  if found then
    if existing.held_tokens<>p_tokens then return 'conflict'; end if;
    return case when existing.finalized_at is null then 'already_held' else 'already_finalized' end;
  end if;

  if usage_event.status <> 'reserved' or exists (
    select from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation and finalized_at is not null
  ) then return 'unavailable'; end if;
  if p_tokens::numeric + coalesce((
    select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation
  ),0) > usage_event.reserved_tokens then return 'usage_budget_exceeded'; end if;

  principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,p_order);
  if principal is null then return 'unavailable'; end if;
  if p_tokens::numeric + coalesce((
    select sum(coalesce(actual_tokens,held_tokens)) from teviq_billing_private.regional_prepaid_allocations
    where order_id=p_order
  ),0) > principal then return 'insufficient_lot_tokens'; end if;

  insert into teviq_billing_private.regional_prepaid_allocations (reservation_id,order_id,held_tokens,held_at)
  values (p_reservation,p_order,p_tokens,clock_timestamp());
  return 'held';
end;
$$;
