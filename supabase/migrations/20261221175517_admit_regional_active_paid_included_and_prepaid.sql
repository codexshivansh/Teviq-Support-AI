-- A sealed active-paid request may own one included portion and an exact
-- prepaid shortfall. Existing grace and fully included parents retain shape.
alter table teviq_billing_private.regional_funded_admissions
  add column included_hold_tokens integer,
  drop constraint regional_funded_admission_mode_check,
  add constraint regional_funded_admission_mode_check check (
    (funding_mode='prepaid_grace' and signed_renewal_digest is not null and included_hold_tokens is null)
    or (funding_mode='paid_included' and signed_renewal_digest is null and included_hold_tokens is null
      and cap_policy_request_id is null)
    or (funding_mode='paid_included_prepaid' and signed_renewal_digest is null and included_hold_tokens is not null
      and included_hold_tokens>=0 and included_hold_tokens<maximum_tokens)
  );

create index regional_funded_admissions_split_cycle_idx
  on teviq_billing_private.regional_funded_admissions(paid_cycle_payment_id)
  where funding_mode='paid_included_prepaid';

create or replace function teviq_billing_private.sum_regional_paid_included_commitments(p_cycle_payment_id text)
returns bigint language sql volatile set search_path='' as $$
  select coalesce(sum(case
    when admission.funding_mode='paid_included_prepaid' then admission.included_hold_tokens
    when receipt.total_tokens between 0 and admission.maximum_tokens and not receipt.over_ceiling then receipt.total_tokens
    else admission.maximum_tokens end),0)
  from teviq_billing_private.regional_funded_admissions admission
  left join teviq_billing_private.regional_paid_included_settlements settled
    on settled.reservation_id=admission.reservation_id
  left join teviq_billing_private.regional_groq_receipts receipt on receipt.reservation_id=settled.reservation_id
  where admission.funding_mode in ('paid_included','paid_included_prepaid')
    and admission.paid_cycle_payment_id=p_cycle_payment_id;
$$;

create function teviq_billing_private.sum_effective_regional_prepaid_commitments(p_order uuid)
returns bigint language sql volatile set search_path='' as $$
  select coalesce(sum(coalesce(actual_tokens,held_tokens)),0)
  from teviq_billing_private.regional_prepaid_allocations where order_id=p_order
$$;

create function teviq_billing_private.read_regional_prepaid_cap_commitments(
  p_brand text,p_currency text,p_paid_cycle_payment_id text,p_day_start timestamptz,p_day_end timestamptz
) returns table(day_spent numeric,cycle_spent numeric) language sql volatile set search_path='' as $$
  select coalesce(sum(coalesce(allocation.actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.admitted_at>=p_day_start and admission.admitted_at<p_day_end),0),
    coalesce(sum(coalesce(allocation.actual_tokens,allocation.held_tokens)::numeric*admission.rate_subminor_per_token)
      filter(where admission.paid_cycle_payment_id=p_paid_cycle_payment_id),0)
  from teviq_billing_private.regional_funded_admissions admission
  join teviq_billing_private.regional_prepaid_allocations allocation on allocation.reservation_id=admission.reservation_id
  where admission.brand_id=p_brand and admission.currency=p_currency and
    (admission.paid_cycle_payment_id=p_paid_cycle_payment_id
      or (admission.admitted_at>=p_day_start and admission.admitted_at<p_day_end))
$$;

revoke all on function teviq_billing_private.sum_effective_regional_prepaid_commitments(uuid),
  teviq_billing_private.read_regional_prepaid_cap_commitments(text,text,text,timestamptz,timestamptz)
  from public,anon,authenticated,service_role;

create function teviq_billing_private.admit_regional_meta_active_paid(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid,p_allow_prepaid boolean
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
  included_tokens integer;
  prepaid_tokens integer;
  rate_version text;
  rate_per_token integer;
  cap jsonb;
  owner_day date;
  owner_day_start timestamptz;
  owner_day_end timestamptz;
  day_spent numeric;
  cycle_spent numeric;
  request_cost numeric;
  remaining bigint;
  principal bigint;
  takes bigint;
  lot_id uuid;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_reservation is null or p_inbox is null or p_worker is null or p_operation is null
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('whatsapp','instagram')
    or p_model is null or p_model !~ '^[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$'
    or p_max_tokens is null or p_max_tokens<=0 or p_global_daily_max is null or p_global_daily_max<=0 or p_allow_prepaid is null
  then return 'invalid_admission'; end if;

  perform pg_advisory_xact_lock(71224701);
  select admission.*,event.model,event.brand_id as usage_brand into prior
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on event.id=admission.reservation_id
    where admission.reservation_id=p_reservation or admission.inbox_id=p_inbox
      or admission.reply_operation_id=p_operation
    order by (admission.reservation_id=p_reservation) desc limit 1;
  if found then
    if (prior.funding_mode='paid_included' or (p_allow_prepaid and prior.funding_mode='paid_included_prepaid'))
      and (prior.reservation_id,prior.brand_id,prior.usage_brand,prior.channel,prior.model,
        prior.currency,prior.inbox_id,prior.reply_operation_id,prior.maximum_tokens) is not distinct from
      (p_reservation,p_brand,p_brand,p_channel,p_model,p_currency,p_inbox,p_operation,p_max_tokens)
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

  included_tokens := least(p_max_tokens,(billing->>'includedAllowanceTokens')::bigint
    - teviq_billing_private.sum_regional_paid_included_commitments(cycle_payment_id));
  if included_tokens<0 then return 'funding_history_requires_review'; end if;
  prepaid_tokens := p_max_tokens-included_tokens;
  if prepaid_tokens>0 and not p_allow_prepaid then return 'insufficient_included_tokens'; end if;
  rate_version := case p_currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  rate_per_token := case p_currency when 'INR' then 20000 else 399 end;

  if prepaid_tokens>0 then
    if exists (
      select from teviq_billing_private.regional_prepaid_allocations allocation
      join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
      left join teviq_billing_private.regional_funded_admissions admission on admission.reservation_id=allocation.reservation_id
      where issued.brand_id=p_brand and (admission.reservation_id is null
        or (admission.brand_id,admission.currency) is distinct from (issued.brand_id,issued.currency))
    ) then return 'funding_history_requires_review'; end if;
    cap := teviq_billing_private.lock_regional_paid_usage_cap_policy(p_brand,contract_request_id,p_currency,rate_version);
    if coalesce(cap->>'status','') not in ('configured','disabled','unconfigured')
    then return 'cap_policy_unavailable'; end if;

    if cap->>'dailyCapSubminor' is not null then
      owner_day := (observed_at at time zone (cap->>'businessTimezone'))::date;
      owner_day_start := owner_day::timestamp at time zone (cap->>'businessTimezone');
      owner_day_end := (owner_day+1)::timestamp at time zone (cap->>'businessTimezone');
      finish_before := least(finish_before,owner_day_end);
    end if;
    select commitments.day_spent, commitments.cycle_spent into day_spent,cycle_spent
      from teviq_billing_private.read_regional_prepaid_cap_commitments(
        p_brand,p_currency,cycle_payment_id,owner_day_start,owner_day_end
      ) commitments;
    request_cost := prepaid_tokens::numeric*rate_per_token;
    if day_spent+request_cost>(cap->>'dailyCapSubminor')::bigint then return 'daily_spending_cap'; end if;
    if cycle_spent+request_cost>(cap->>'cycleCapSubminor')::bigint then return 'cycle_spending_cap'; end if;
  end if;

  -- An expired deadline or a short second lot rolls back every hold and the
  -- daily usage event. Grace never enters this active-paid transaction.
  begin
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(p_reservation,p_brand,safety_day,p_channel,p_model,p_max_tokens,observed_at);
    remaining := prepaid_tokens;
    if remaining>0 then
      for lot_id in
        select issued.id from teviq_billing_private.regional_prepaid_orders issued
        join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
        where issued.brand_id=p_brand and issued.currency=p_currency order by issued.id
      loop
        principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,lot_id);
        if principal is null then continue; end if;
        takes := least(remaining,principal-teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_id));
        if takes<=0 then continue; end if;
        if teviq_billing_private.hold_regional_prepaid_tokens(p_brand,p_currency,p_reservation,lot_id,takes)
          is distinct from 'held'
        then raise exception 'Unexpected regional prepaid allocation result'; end if;
        remaining := remaining-takes;
        exit when remaining=0;
      end loop;
      if remaining<>0 then raise exception using errcode='TRP01',message='insufficient_prepaid_tokens'; end if;
    end if;

    observed_at := clock_timestamp();
    if observed_at>=finish_before then raise exception using errcode='TRP01',message='admission_deadline_passed'; end if;
    insert into teviq_billing_private.regional_funded_admissions(
      reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,cap_policy_request_id,
      inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,
      admitted_at,execution_before,funding_mode,included_hold_tokens
    ) values (
      p_reservation,p_brand,p_currency,p_channel,contract_request_id,cycle_payment_id,(cap->>'requestId')::uuid,
      p_inbox,p_operation,rate_version,rate_per_token,p_max_tokens,observed_at,finish_before,
      case when prepaid_tokens=0 then 'paid_included' else 'paid_included_prepaid' end,
      case when prepaid_tokens>0 then included_tokens end
    );
    return 'reserved';
  exception when sqlstate 'TRP01' then
    return sqlerrm;
  end;
end;
$$;

create or replace function teviq_billing_private.admit_regional_meta_paid_included(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.admit_regional_meta_active_paid(
    p_reservation,p_brand,p_currency,p_channel,p_model,p_max_tokens,p_global_daily_max,p_inbox,p_worker,p_operation,false
  )
$$;

create function teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
  p_reservation uuid,p_brand text,p_currency text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_inbox bigint,p_worker uuid,p_operation uuid
) returns text language sql volatile set search_path='' as $$
  select teviq_billing_private.admit_regional_meta_active_paid(
    p_reservation,p_brand,p_currency,p_channel,p_model,p_max_tokens,p_global_daily_max,p_inbox,p_worker,p_operation,true
  )
$$;

revoke all on function teviq_billing_private.admit_regional_meta_active_paid(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid,boolean),
  teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid)
  from public,anon,authenticated,service_role;
