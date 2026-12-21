-- Sealed regional grace admissions. The only writer below records a row after
-- the daily event and every prepaid allocation have committed to this transaction.
create table teviq_billing_private.regional_funded_admissions (
  reservation_id uuid primary key references public.ai_usage_events(id),
  brand_id text not null,
  currency text not null,
  channel text not null check (channel in ('whatsapp','instagram')),
  contract_request_id uuid not null references teviq_billing_private.regional_credit_contract_reservations(request_id),
  paid_cycle_payment_id text not null references teviq_billing_private.regional_paid_cycles(payment_id),
  signed_renewal_digest text not null references teviq_billing_private.regional_renewal_observations(receipt_digest),
  cap_policy_request_id uuid references teviq_billing_private.regional_paid_usage_cap_policies(request_id),
  -- Retain only the opaque ID so deletion or erasure of an inbox record can
  -- never discard or block the historical financial admission.
  inbox_id bigint not null unique check (inbox_id>0),
  reply_operation_id uuid not null unique,
  usage_price_version text not null,
  rate_subminor_per_token integer not null,
  maximum_tokens integer not null check (maximum_tokens>0),
  admitted_at timestamptz not null check (isfinite(admitted_at)),
  execution_before timestamptz not null check (isfinite(execution_before) and execution_before>admitted_at),
  foreign key (brand_id,currency) references teviq_billing_private.regional_credit_contract_reservations(brand_id,currency),
  check ((currency,usage_price_version,rate_subminor_per_token) in (
    ('INR','credit-recharge-inr-v2',20000),('USD','credit-recharge-usd-v1',399)
  ))
);
create index regional_funded_admissions_day_idx
  on teviq_billing_private.regional_funded_admissions(brand_id,currency,admitted_at);
create index regional_funded_admissions_cycle_idx
  on teviq_billing_private.regional_funded_admissions(brand_id,currency,paid_cycle_payment_id);
alter table teviq_billing_private.regional_funded_admissions enable row level security;
revoke all on teviq_billing_private.regional_funded_admissions
  from public,anon,authenticated,service_role;

create function teviq_billing_private.admit_regional_meta_prepaid_grace(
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
    if (prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,prior.currency,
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

revoke all on function teviq_billing_private.admit_regional_meta_prepaid_grace(
  uuid,text,text,text,text,integer,integer,bigint,uuid,uuid
) from public,anon,authenticated,service_role;
