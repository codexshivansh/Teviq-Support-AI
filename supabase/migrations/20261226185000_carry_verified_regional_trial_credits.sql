-- Preserve the contracted paid allowance. A first-cycle carry-forward is an
-- independent, expiring source whose immutable snapshot also backs its notice.
-- Preserve exact JS-safe totals after adding 1,000,000 contracted paid tokens.
alter table teviq_billing_private.regional_trials
  add constraint regional_trial_token_cap_with_paid_allowance
  check (token_cap <= 9007199253740991 - 1000000);

create table teviq_billing_private.regional_trial_carry_grants (
  trial_id uuid primary key references teviq_billing_private.regional_trials(id),
  payment_id text not null unique references teviq_billing_private.regional_paid_cycles(payment_id),
  token_cap bigint not null check (token_cap > 0),
  committed_tokens bigint not null check (committed_tokens >= 0),
  carried_tokens bigint not null check (carried_tokens > 0 and carried_tokens = token_cap - committed_tokens),
  expires_at timestamptz not null check (isfinite(expires_at)),
  recorded_at timestamptz not null check (isfinite(recorded_at) and expires_at > recorded_at)
);
alter table teviq_billing_private.regional_trial_carry_grants enable row level security;
revoke all on teviq_billing_private.regional_trial_carry_grants from public,anon,authenticated,service_role;

create function teviq_billing_private.carry_verified_regional_trial_credits()
returns trigger language plpgsql security definer set search_path='' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  committed bigint;
  carried bigint;
  observed_at timestamptz;
begin
  -- Payment recording holds the workspace lock. Trial reservations,
  -- reconciliation and operator adjustments take that same lock first.
  -- Do not acquire the global usage lock after holding the workspace lock.
  select t.* into trial
  from teviq_billing_private.regional_trials t
  join teviq_billing_private.regional_paid_mandates mandate
    on mandate.provider_subscription_id = t.provider_subscription_id
  join teviq_billing_private.regional_credit_contract_reservations contract
    on contract.request_id = t.contract_request_id
  where t.source = 'mandate' and t.suspended_at is null and t.brand_id <> 'teviq'
    and (t.provider_subscription_id,t.brand_id,t.owner_id,t.currency,t.reviewed_setup_id,t.starts_at,t.expires_at)
      = (new.provider_subscription_id,mandate.brand_id,mandate.owner_id,new.currency,
          mandate.reviewed_setup_id,mandate.authorized_at,mandate.first_debit_at)
    and (t.brand_id,t.owner_id,t.business_id,t.currency)
      = (contract.brand_id,contract.workspace_owner_id,contract.business_id,contract.currency)
    and not mandate.review_required and mandate.revoked_at is null
    and exists (
      select from teviq_billing_private.regional_paid_mandate_reviews review
      where review.id = t.reviewed_setup_id and review.withdrawn_at is null
        and (review.brand_id,review.owner_id,review.provider_subscription_id)
          = (t.brand_id,t.owner_id,t.provider_subscription_id)
    )
    and (mandate.currency,mandate.total_minor,mandate.first_debit_at)
      = (new.currency,new.total_minor,new.period_start)
  for update of t;
  if not found or new.included_tokens <> 1000000 then return null; end if;
  if exists (
    select from teviq_billing_private.regional_paid_cycles earlier
    where earlier.provider_subscription_id = new.provider_subscription_id and earlier.payment_id <> new.payment_id
  ) or not exists (
    select from teviq_billing_private.regional_subscription_charge_receipts receipt
    where new.receipt_reference = 'sha256:' || receipt.body_digest
      and (receipt.provider_subscription_id,receipt.payment_id,receipt.invoice_id,receipt.currency,receipt.total_minor)
        = (new.provider_subscription_id,new.payment_id,new.invoice_id,new.currency,new.total_minor)
  ) then return null; end if;

  -- Unknown or outstanding dispatches retain their maximum commitments. A
  -- later reconciliation must never amend or grow a posted carry-forward.
  select coalesce(sum(coalesce(actual_tokens,max_tokens)),0) into committed
  from teviq_billing_private.regional_trial_holds where trial_id = trial.id;
  carried := trial.token_cap - committed;
  observed_at := clock_timestamp();
  if carried <= 0 or observed_at >= new.period_end then return null; end if;

  insert into teviq_billing_private.regional_trial_carry_grants
    (trial_id,payment_id,token_cap,committed_tokens,carried_tokens,expires_at,recorded_at)
    values (trial.id,new.payment_id,trial.token_cap,committed,carried,new.period_end,observed_at);
  perform teviq_billing_private.emit_workspace_notification(
    trial.brand_id,'trial_credits_carried','regional:' || new.payment_id,observed_at,carried,new.included_tokens+carried
  );
  return null;
end;
$$;
revoke all on function teviq_billing_private.carry_verified_regional_trial_credits()
  from public,anon,authenticated,service_role;
create trigger regional_trial_carry_first_paid_cycle
  after insert on teviq_billing_private.regional_paid_cycles for each row
  execute function teviq_billing_private.carry_verified_regional_trial_credits();

-- Admitting a new dispatch uses current time. Settling an already-admitted
-- dispatch uses its sealed original admission time, including delayed receipts.
create function teviq_billing_private.regional_carried_trial_tokens(p_payment text,p_admission_at timestamptz)
returns bigint language sql stable set search_path='' as $$
  select coalesce((select carried_tokens
    from teviq_billing_private.regional_trial_carry_grants
    where payment_id=p_payment and p_admission_at>=recorded_at and p_admission_at<expires_at),0);
$$;
revoke all on function teviq_billing_private.regional_carried_trial_tokens(text,timestamptz)
  from public,anon,authenticated,service_role;

-- Attribute the expiring carry-forward first, then paid included credits.
-- Wallet corrections add included usage to the original charged reservation at
-- the later settlement's event sequence. This leaves prior attributions fixed.
create view teviq_billing_private.regional_trial_carry_usage as
with usage_events as (
  select g.payment_id,g.carried_tokens,s.event_sequence,s.reservation_id,s.included_tokens::bigint as tokens
    from teviq_billing_private.regional_trial_carry_grants g
    join teviq_billing_private.regional_funded_admissions a on a.paid_cycle_payment_id = g.payment_id
    join teviq_billing_private.regional_paid_funding_settlements s using (reservation_id)
  union all
  select g.payment_id,g.carried_tokens,s.event_sequence,r.charged_reservation_id,sum(r.tokens)::bigint
    from teviq_billing_private.regional_trial_carry_grants g
    join teviq_billing_private.regional_funded_admissions a on a.paid_cycle_payment_id = g.payment_id
    join teviq_billing_private.regional_prepaid_funding_returns r on r.charged_reservation_id = a.reservation_id
    join teviq_billing_private.regional_paid_funding_settlements s on s.reservation_id = r.source_reservation_id
    group by g.payment_id,g.carried_tokens,s.event_sequence,r.charged_reservation_id
), allocation as (
  select event.*,
    least(tokens,greatest(0,carried_tokens - coalesce(sum(tokens) over (
      partition by payment_id order by event_sequence,reservation_id
      rows between unbounded preceding and 1 preceding
    ),0)))::bigint as carried_used
  from usage_events event
)
select payment_id,event_sequence,reservation_id,carried_used as trial_carried_tokens,tokens-carried_used as paid_included_tokens
from allocation;
revoke all on teviq_billing_private.regional_trial_carry_usage from public,anon,authenticated,service_role;

-- Shared Website and Meta paid admission ceiling.
create or replace function teviq_billing_private.resolve_signed_regional_paid_included_allowance(
  p_brand text,p_currency text,p_channel text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  paid_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  plan_expires_at timestamptz;
  observed_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand='teviq'
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('widget','whatsapp','instagram')
  then return null; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return null; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and currency=p_currency for share;
  if not found or contract.terms->'monthlyCredits' is distinct from '1000'::jsonb
    or jsonb_typeof(contract.terms->'channels') is distinct from 'array'
    or not (contract.terms->'channels' ? p_channel)
  then return null; end if;

  select * into mandate from teviq_billing_private.regional_paid_mandates
    where brand_id=p_brand and not review_required and revoked_at is null for share;
  if not found then return null; end if;

  -- Inspect the newest period even if its evidence is incomplete. The signed
  -- safety lookup verifies the exact Point 7 version, owner, country, mandate,
  -- original-currency charge, review, and absence of a competing subscription.
  select * into paid_cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=mandate.provider_subscription_id
    order by period_end desc,period_start desc limit 1 for share;
  if not found or paid_cycle.included_tokens<>1000000
    or teviq_billing_private.resolve_regional_paid_daily_safety(
      p_brand,p_currency,contract.request_id,paid_cycle.payment_id) is null
  then return null; end if;

  -- A still-overlapping legacy allowance or unresolved legacy hold requires
  -- reviewed migration. Earlier settled legacy history is left in its ledger.
  if exists (select from public.ai_usage_cycles legacy
    where legacy.brand_id=p_brand and legacy.period_start<paid_cycle.period_end and legacy.period_end>paid_cycle.period_start)
    or exists (select from public.ai_wallet_reservations
      where brand_id=p_brand and status in ('reserved','unknown'))
    or exists (select from public.ai_credit_accounts
      where brand_id=p_brand and (available_subpaise>0 or reserved_subpaise>0))
  then return null; end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where (provider_plan_id,commercial_version)=(contract.provider_plan_id,contract.commercial_version)
      and withdrawn_at is null for share;
  observed_at := clock_timestamp();
  if not found or plan_expires_at is null or paid_cycle.period_start>observed_at
    or paid_cycle.provider_paid_at>observed_at or observed_at>=least(paid_cycle.period_end,plan_expires_at)
  then return null; end if;

  return jsonb_build_object(
    'mode','active_paid','currency',paid_cycle.currency,'channel',p_channel,
    'contractRequestId',contract.request_id,'commercialVersion',contract.commercial_version,
    'paidCyclePaymentId',paid_cycle.payment_id,'periodStart',paid_cycle.period_start,'periodEnd',paid_cycle.period_end,
    'includedAllowanceTokens',paid_cycle.included_tokens
      +teviq_billing_private.regional_carried_trial_tokens(paid_cycle.payment_id,observed_at),'evidenceBefore',least(paid_cycle.period_end,plan_expires_at)
  );
end;
$$;

-- Settle both constituent sources through the existing paid and prepaid journal.
create or replace function teviq_billing_private.settle_regional_paid_funding(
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
      + teviq_billing_private.regional_carried_trial_tokens(admission.paid_cycle_payment_id,admission.admitted_at)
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
