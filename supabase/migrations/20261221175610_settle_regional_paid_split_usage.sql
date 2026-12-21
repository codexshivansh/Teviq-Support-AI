-- Order private paid admissions and settlements under the shared budget lock.
-- Existing pure holds predate new mixed settlements and do not need a backfill.
create sequence teviq_billing_private.regional_paid_funding_event_sequence;
alter table teviq_billing_private.regional_funded_admissions add column paid_admission_sequence bigint
  unique check (paid_admission_sequence>0);
create function teviq_billing_private.stamp_regional_paid_funding_order()
returns trigger language plpgsql set search_path='' as $$
begin
  if new.funding_mode in ('paid_included','paid_included_prepaid') then
    perform pg_advisory_xact_lock(71224701);
    new.paid_admission_sequence := nextval('teviq_billing_private.regional_paid_funding_event_sequence');
  else
    new.paid_admission_sequence := null;
  end if;
  return new;
end;
$$;
create trigger stamp_regional_paid_funding_order before insert
  on teviq_billing_private.regional_funded_admissions for each row
  execute function teviq_billing_private.stamp_regional_paid_funding_order();

create table teviq_billing_private.regional_paid_funding_settlements (
  reservation_id uuid primary key references teviq_billing_private.regional_groq_receipts(reservation_id),
  event_sequence bigint not null unique check (event_sequence>0),
  included_tokens integer not null check (included_tokens>=0),
  settled_at timestamptz not null check (isfinite(settled_at)),
  receipt_digest text not null check (receipt_digest ~ '^[a-f0-9]{64}$')
);
create table teviq_billing_private.regional_prepaid_funding_returns (
  source_reservation_id uuid not null references teviq_billing_private.regional_paid_funding_settlements(reservation_id),
  charged_reservation_id uuid not null references teviq_billing_private.regional_paid_funding_settlements(reservation_id),
  order_id uuid not null,
  tokens bigint not null check (tokens>0),
  primary key (source_reservation_id,charged_reservation_id,order_id),
  foreign key (charged_reservation_id,order_id)
    references teviq_billing_private.regional_prepaid_allocations(reservation_id,order_id),
  check (source_reservation_id<>charged_reservation_id)
);
create index regional_prepaid_funding_returns_charged_idx
  on teviq_billing_private.regional_prepaid_funding_returns(charged_reservation_id,order_id);
alter table teviq_billing_private.regional_paid_funding_settlements enable row level security;
alter table teviq_billing_private.regional_prepaid_funding_returns enable row level security;
revoke all on teviq_billing_private.regional_paid_funding_settlements,
  teviq_billing_private.regional_prepaid_funding_returns,
  teviq_billing_private.regional_paid_funding_event_sequence from public,anon,authenticated,service_role;

-- Keep receipt-derived usage immutable. This projection is also used by the
-- owner balance, prepaid lot capacity, and both modes of owner spending caps.
create view teviq_billing_private.effective_regional_prepaid_allocations as
select allocation.reservation_id,allocation.order_id,allocation.held_tokens,allocation.finalized_at,
  allocation.actual_tokens-coalesce(restored.tokens,0) as effective_actual_tokens
from teviq_billing_private.regional_prepaid_allocations allocation
left join lateral (
  select sum(correction.tokens)::bigint as tokens
  from teviq_billing_private.regional_prepaid_funding_returns correction
  where (correction.charged_reservation_id,correction.order_id)=(allocation.reservation_id,allocation.order_id)
) restored on true;
revoke all on teviq_billing_private.effective_regional_prepaid_allocations from public,anon,authenticated,service_role;

create or replace function teviq_billing_private.sum_effective_regional_prepaid_commitments(p_order uuid)
returns bigint language sql volatile set search_path='' as $$
  select coalesce(sum(coalesce(effective_actual_tokens,held_tokens)),0)::bigint
  from teviq_billing_private.effective_regional_prepaid_allocations where order_id=p_order;
$$;

create or replace function teviq_billing_private.read_regional_prepaid_cap_commitments(
  p_brand text,p_currency text,p_paid_cycle_payment_id text,p_day_start timestamptz,p_day_end timestamptz
) returns table(day_spent numeric,cycle_spent numeric) language sql volatile set search_path='' as $$
  select coalesce(sum(coalesce(allocation.effective_actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.admitted_at>=p_day_start and admission.admitted_at<p_day_end),0),
    coalesce(sum(coalesce(allocation.effective_actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.paid_cycle_payment_id=p_paid_cycle_payment_id),0)
  from teviq_billing_private.regional_funded_admissions admission
  join teviq_billing_private.effective_regional_prepaid_allocations allocation
    on allocation.reservation_id=admission.reservation_id
  where admission.brand_id=p_brand and admission.currency=p_currency
    and (admission.paid_cycle_payment_id=p_paid_cycle_payment_id or
      (admission.admitted_at>=p_day_start and admission.admitted_at<p_day_end));
$$;

create or replace function teviq_billing_private.sum_regional_paid_included_commitments(p_cycle_payment_id text)
returns bigint language sql volatile set search_path='' as $$
  select coalesce(sum(coalesce(settlement.included_tokens,legacy_receipt.total_tokens,
    admission.included_hold_tokens,admission.maximum_tokens)+coalesce(restored.tokens,0)),0)::bigint
  from teviq_billing_private.regional_funded_admissions admission
  left join teviq_billing_private.regional_paid_funding_settlements settlement
    on settlement.reservation_id=admission.reservation_id
  left join teviq_billing_private.regional_paid_included_settlements legacy_settlement
    on legacy_settlement.reservation_id=admission.reservation_id
  left join teviq_billing_private.regional_groq_receipts legacy_receipt
    on legacy_receipt.reservation_id=legacy_settlement.reservation_id and not legacy_receipt.over_ceiling
      and legacy_receipt.total_tokens between 0 and admission.maximum_tokens
  left join lateral (
    select sum(correction.tokens)::bigint as tokens
    from teviq_billing_private.regional_prepaid_funding_returns correction
    where correction.charged_reservation_id=admission.reservation_id
  ) restored on true
  where admission.paid_cycle_payment_id=p_cycle_payment_id
    and admission.funding_mode in ('paid_included','paid_included_prepaid');
$$;

-- The budget lock serializes prior settlements. Follow their sequence and
-- return each target's last funded lot first, preserving its original charges.
create function teviq_billing_private.plan_regional_prepaid_funding_returns(
  p_brand text,p_currency text,p_contract uuid,p_cycle text,p_admission_sequence bigint,p_released bigint
) returns table(target_reservation_id uuid,order_id uuid,tokens bigint) language sql stable set search_path='' as $$
  with eligible as (
    select target.reservation_id,allocation.order_id,allocation.effective_actual_tokens,
      sum(allocation.effective_actual_tokens) over (
        order by terminal.event_sequence,allocation.order_id desc rows between unbounded preceding and 1 preceding
      ) as prior
    from teviq_billing_private.regional_paid_funding_settlements terminal
    join teviq_billing_private.regional_funded_admissions target on target.reservation_id=terminal.reservation_id
    join teviq_billing_private.effective_regional_prepaid_allocations allocation
      on allocation.reservation_id=target.reservation_id
    where terminal.event_sequence>p_admission_sequence and allocation.effective_actual_tokens>0
      and target.funding_mode='paid_included_prepaid'
      and (target.brand_id,target.currency,target.contract_request_id,target.paid_cycle_payment_id)
        =(p_brand,p_currency,p_contract,p_cycle)
  )
  select eligible.reservation_id,eligible.order_id,
    least(eligible.effective_actual_tokens,p_released-coalesce(eligible.prior,0))::bigint
  from eligible where coalesce(eligible.prior,0)<p_released;
$$;

create function teviq_billing_private.settle_regional_paid_funding(
  p_brand text,p_reservation uuid,p_dispatch uuid,p_expected_mode text
) returns text language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  event public.ai_usage_events%rowtype;
  receipt teviq_billing_private.regional_groq_receipts%rowtype;
  terminal teviq_billing_private.regional_paid_funding_settlements%rowtype;
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
  settlement_at timestamptz;
  original_included bigint;
  original_prepaid bigint;
  available_included bigint;
  included_used integer;
  remaining bigint;
  allocated bigint := 0;
  use_tokens bigint;
  lot_id uuid;
  outcome text;
  digest text;
  correction_plan jsonb;
  is_replay boolean;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_dispatch is null
  then return 'settlement_unavailable'; end if;

  -- A finished response belongs to its original cycle even after access ends.
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'settlement_unavailable'; end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand and funding_mode=p_expected_mode and funding_mode in ('paid_included','paid_included_prepaid') for share;
  if not found then return 'settlement_unavailable'; end if;
  select * into event from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found or (event.channel,event.reserved_tokens) is distinct from (admission.channel,admission.maximum_tokens)
    or exists (select from public.ai_wallet_reservations where id=p_reservation)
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

  original_included := coalesce(admission.included_hold_tokens,admission.maximum_tokens);
  original_prepaid := admission.maximum_tokens-original_included;
  digest := encode(sha256(convert_to(jsonb_build_array(
    'regional-paid-funding-v1',p_brand,p_reservation,p_dispatch,admission.currency,
    admission.contract_request_id,admission.paid_cycle_payment_id,receipt.provider_request_id,
    receipt.completion_id,receipt.prompt_tokens,receipt.completion_tokens,
    receipt.total_tokens,receipt.response_model,receipt.cached_prompt_tokens
  )::text,'UTF8')),'hex');

  select * into terminal from teviq_billing_private.regional_paid_funding_settlements where reservation_id=p_reservation;
  is_replay := found;
  if is_replay then
    settlement_at := terminal.settled_at;
    included_used := terminal.included_tokens;
    if terminal.receipt_digest<>digest or included_used>receipt.total_tokens then return 'settlement_conflict'; end if;
  elsif admission.funding_mode='paid_included' then
    -- Existing pure settlements predate the mixed journal. Preserve their
    -- original receipt and historical replay.
    select settled_at into settlement_at from teviq_billing_private.regional_paid_included_settlements
      where reservation_id=p_reservation;
    if found then
      if exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=p_reservation)
        or (event.status,event.completed_at,event.prompt_tokens,event.completion_tokens,event.total_tokens)
          is distinct from ('completed',settlement_at,receipt.prompt_tokens,receipt.completion_tokens,receipt.total_tokens)
      then return 'settlement_conflict'; end if;
      return 'already_settled';
    end if;
  end if;

  if is_replay then
    if (event.status,event.completed_at,event.prompt_tokens,event.completion_tokens,event.total_tokens)
      is distinct from ('completed',settlement_at,receipt.prompt_tokens,receipt.completion_tokens,receipt.total_tokens)
    then return 'settlement_conflict'; end if;
  else
    if event.status not in ('reserved','unknown') or (event.status='reserved' and event.completed_at is not null)
      or event.prompt_tokens is not null or event.completion_tokens is not null
      or (event.total_tokens is not null and (event.status<>'unknown' or event.total_tokens<>event.reserved_tokens))
    then return 'settlement_conflict'; end if;

    select cycle.included_tokens into available_included
      from teviq_billing_private.regional_paid_cycles cycle
      join teviq_billing_private.regional_paid_mandates mandate
        on mandate.provider_subscription_id=cycle.provider_subscription_id
      where (cycle.payment_id,cycle.currency,mandate.brand_id)=(admission.paid_cycle_payment_id,admission.currency,p_brand)
      for share of cycle;
    if not found then return 'settlement_conflict'; end if;
    available_included := available_included
      - teviq_billing_private.sum_regional_paid_included_commitments(admission.paid_cycle_payment_id);
    if available_included<0 then return 'settlement_conflict'; end if;
    included_used := least(receipt.total_tokens,original_included+available_included);
    select jsonb_agg(plan) into correction_plan
      from teviq_billing_private.plan_regional_prepaid_funding_returns(
        p_brand,admission.currency,admission.contract_request_id,admission.paid_cycle_payment_id,
        coalesce(admission.paid_admission_sequence,0),greatest(0,original_included-included_used)
      ) plan;

    -- Lock the union before any journal changes, in the same order used by
    -- lot admission. A signed adjustment that already won leaves the holds intact.
    for lot_id in
      select entry.order_id from teviq_billing_private.regional_prepaid_allocations entry
        where entry.reservation_id=p_reservation
      union select plan.order_id from jsonb_to_recordset(coalesce(correction_plan,'[]'))
        as plan(target_reservation_id uuid,order_id uuid,tokens bigint)
      order by 1
    loop
      if teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,admission.currency,lot_id) is null
      then return 'lot_review_required'; end if;
    end loop;
  end if;

  remaining := receipt.total_tokens-included_used;
  for allocation in select entry.*
    from teviq_billing_private.regional_prepaid_allocations entry
    join teviq_billing_private.regional_prepaid_orders issued on issued.id=entry.order_id
    where entry.reservation_id=p_reservation and (issued.brand_id,issued.currency)=(p_brand,admission.currency)
    order by entry.order_id
  loop
    use_tokens := least(remaining,allocation.held_tokens);
    if is_replay then
      if allocation.finalized_at is null or (allocation.actual_tokens,allocation.outcome_evidence_sha256)
        is distinct from (use_tokens,digest)
      then return 'settlement_conflict'; end if;
    elsif allocation.finalized_at is not null then
      return 'settlement_conflict';
    end if;
    allocated := allocated+allocation.held_tokens;
    remaining := remaining-use_tokens;
  end loop;
  if allocated<>original_prepaid or remaining<>0 or exists (
    select from teviq_billing_private.regional_prepaid_allocations entry
    join teviq_billing_private.regional_prepaid_orders issued on issued.id=entry.order_id
    where entry.reservation_id=p_reservation and (issued.brand_id,issued.currency) is distinct from (p_brand,admission.currency)
  ) then return 'settlement_conflict'; end if;
  if is_replay then return 'already_settled'; end if;

  remaining := receipt.total_tokens-included_used;
  for allocation in select * from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation order by order_id
  loop
    use_tokens := least(remaining,allocation.held_tokens);
    outcome := teviq_billing_private.finalize_regional_prepaid_tokens(p_brand,admission.currency,
      p_reservation,allocation.order_id,use_tokens,digest);
    if outcome is distinct from (case when use_tokens=0 then 'released' else 'settled' end)
    then raise exception 'Sealed paid funding allocation changed during settlement'; end if;
    remaining := remaining-use_tokens;
  end loop;

  settlement_at := clock_timestamp();
  insert into teviq_billing_private.regional_paid_funding_settlements
    (reservation_id,event_sequence,included_tokens,settled_at,receipt_digest)
  values (p_reservation,nextval('teviq_billing_private.regional_paid_funding_event_sequence'),
    included_used,settlement_at,digest);
  insert into teviq_billing_private.regional_prepaid_funding_returns
    (source_reservation_id,charged_reservation_id,order_id,tokens)
  select p_reservation,plan.target_reservation_id,plan.order_id,plan.tokens
  from jsonb_to_recordset(coalesce(correction_plan,'[]')) as plan(target_reservation_id uuid,order_id uuid,tokens bigint);
  update public.ai_usage_events set prompt_tokens=receipt.prompt_tokens,completion_tokens=receipt.completion_tokens,
    total_tokens=receipt.total_tokens,status='completed',completed_at=settlement_at where id=p_reservation;
  return 'settled';
end;
$$;

create or replace function teviq_billing_private.settle_regional_paid_included_usage(
  p_brand text,p_reservation uuid,p_dispatch uuid
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.settle_regional_paid_funding(p_brand,p_reservation,p_dispatch,'paid_included');
$$;

create function teviq_billing_private.settle_regional_paid_split_usage(
  p_brand text,p_reservation uuid,p_dispatch uuid
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.settle_regional_paid_funding(p_brand,p_reservation,p_dispatch,'paid_included_prepaid');
$$;

revoke all on function teviq_billing_private.stamp_regional_paid_funding_order(),
  teviq_billing_private.sum_effective_regional_prepaid_commitments(uuid),
  teviq_billing_private.read_regional_prepaid_cap_commitments(text,text,text,timestamptz,timestamptz),
  teviq_billing_private.plan_regional_prepaid_funding_returns(text,text,uuid,text,bigint,bigint),
  teviq_billing_private.settle_regional_paid_funding(text,uuid,uuid,text),
  teviq_billing_private.settle_regional_paid_included_usage(text,uuid,uuid),
  teviq_billing_private.settle_regional_paid_split_usage(text,uuid,uuid)
  from public,anon,authenticated,service_role;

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

  -- An exact parent seals all of its lots. Replay can read an existing
  -- allocation above, but a new lot must be allocated before parent insert.
  if usage_event.status <> 'reserved' or exists (
    select from teviq_billing_private.regional_funded_admissions where reservation_id=p_reservation
  ) or exists (
    select from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation and finalized_at is not null
  ) then return 'unavailable'; end if;
  if p_tokens::numeric + coalesce((
    select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation
  ),0) > usage_event.reserved_tokens then return 'usage_budget_exceeded'; end if;

  principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,p_order);
  if principal is null then return 'unavailable'; end if;
  if p_tokens::numeric + teviq_billing_private.sum_effective_regional_prepaid_commitments(p_order) > principal then return 'insufficient_lot_tokens'; end if;

  insert into teviq_billing_private.regional_prepaid_allocations (reservation_id,order_id,held_tokens,held_at)
  values (p_reservation,p_order,p_tokens,clock_timestamp());
  return 'held';
end;
$$;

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
  select commitments.day_spent,commitments.cycle_spent into day_spent,cycle_spent
    from teviq_billing_private.read_regional_prepaid_cap_commitments(
      p_brand,p_currency,paid_cycle.payment_id,owner_day_start,owner_day_end
    ) commitments;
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
      select least(remaining,principal-teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_id))::bigint
        into takes;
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


-- Show one owner and contract's original regional token accounting using a
-- single read snapshot. Available principal follows the funding lot proof,
-- without taking its order locks in a read-only transaction.
create or replace function teviq_billing_private.read_owner_regional_prepaid_balance(
  p_brand text,p_actor text,p_contract uuid
) returns jsonb language plpgsql stable set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  usage_price_version text;
  balance jsonb;
begin
  select reservation.* into contract
    from teviq_billing_private.regional_credit_contract_reservations reservation
    join teviq_billing_private.workspace_billing_country_bindings binding
      on (binding.brand_id,binding.workspace_owner_id,binding.business_id,binding.country_code,binding.policy_version,binding.currency)
      = (reservation.brand_id,reservation.workspace_owner_id,reservation.business_id,reservation.country_code,
         reservation.policy_version,reservation.currency)
    where reservation.brand_id=p_brand and reservation.workspace_owner_id=p_actor and reservation.request_id=p_contract
      and public.resolve_reviewed_workspace_billing_market(p_brand,p_actor) is not null;
  if not found then return null; end if;
  usage_price_version := case
    when (contract.commercial_version,contract.currency)=('credit-subscription-inr-v2','INR') then 'credit-recharge-inr-v2'
    when (contract.commercial_version,contract.currency)=('credit-subscription-usd-v1','USD') then 'credit-recharge-usd-v1'
  end;
  if usage_price_version is null then return null; end if;

  with lots as (
    select issued.price_version,issued.credit_tokens,usage.held,usage.consumed,
      issued.credit_tokens::numeric-usage.held-usage.consumed as remaining,
      exists (select from teviq_billing_private.regional_prepaid_adjustments adjustment
        where adjustment.order_id=issued.id) as adjusted,
      -- This proof matches lock_regional_prepaid_funding_lot.
      exists (
        select from teviq_billing_private.regional_prepaid_capture_receipts receipt
        join teviq_billing_private.regional_prepaid_checkout_windows checkout_window on checkout_window.order_id=receipt.order_id
        where receipt.order_id=issued.id and receipt.provider_payment_id=credit.provider_payment_id
          and receipt.webhook_body_digest is not null
          and receipt.provider_payment_created_epoch>=ceil(extract(epoch from checkout_window.authorized_at))
          and receipt.provider_event_created_epoch>=receipt.provider_payment_created_epoch
          and receipt.provider_event_created_epoch+1<=extract(epoch from checkout_window.checkout_before)
          and receipt.provider_event_created_epoch<=floor(extract(epoch from receipt.received_at))
      ) as timely
    from teviq_billing_private.regional_prepaid_orders issued
    join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
    cross join lateral (
      select coalesce(sum(allocation.held_tokens) filter(where allocation.finalized_at is null),0) as held,
        coalesce(sum(allocation.effective_actual_tokens) filter(where allocation.finalized_at is not null),0) as consumed
      from teviq_billing_private.effective_regional_prepaid_allocations allocation where allocation.order_id=issued.id
    ) usage
    where issued.brand_id=p_brand and issued.currency=contract.currency
  )
  select case when coalesce(bool_or(remaining<0 or price_version<>usage_price_version),false) then null else
    jsonb_build_object(
      'contractRequestId',contract.request_id,'commercialVersion',contract.commercial_version,
      'currency',contract.currency,'usagePriceVersion',usage_price_version,
      'postedTokens',coalesce(sum(credit_tokens),0)::text,
      'availableTokens',coalesce(sum(remaining) filter(where not adjusted and timely),0)::text,
      'heldTokens',coalesce(sum(held),0)::text,
      'consumedTokens',coalesce(sum(consumed),0)::text,
      'adjustmentBlockedTokens',coalesce(sum(remaining) filter(where adjusted),0)::text,
      'reviewBlockedTokens',coalesce(sum(remaining) filter(where not adjusted and not timely),0)::text
    ) end into balance from lots;
  return balance;
end;
$$;
