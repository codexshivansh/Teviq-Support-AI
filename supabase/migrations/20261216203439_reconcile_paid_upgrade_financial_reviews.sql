alter table public.billing_paid_upgrade_intents
  add column proration_financial_review_at timestamptz,
  add column proration_financial_review_reason text,
  add column proration_provider_refunded_paise integer not null default 0 check (proration_provider_refunded_paise >= 0),
  add constraint paid_upgrade_financial_review_evidence check (
    (proration_financial_review_at is null and proration_financial_review_reason is null and proration_provider_refunded_paise = 0)
    or (proration_financial_review_at is not null and proration_bound_at is not null
      and proration_financial_review_reason is not null and proration_financial_review_reason in ('refund','dispute'))
  );
create index billing_paid_upgrade_financial_review_idx
  on public.billing_paid_upgrade_intents(proration_financial_review_at,quote_id)
  where proration_financial_review_at is not null;

create table public.billing_paid_upgrade_refunds (
  provider_refund_id text primary key check (provider_refund_id ~ '^rfnd_[A-Za-z0-9]+$'),
  quote_id uuid not null references public.billing_paid_upgrade_intents(quote_id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  provider_order_id text not null check (provider_order_id ~ '^order_[A-Za-z0-9]+$'),
  amount_paise integer not null check (amount_paise > 0),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default clock_timestamp()
);
create index billing_paid_upgrade_refunds_quote_idx on public.billing_paid_upgrade_refunds(quote_id);

create table public.billing_paid_upgrade_disputes (
  provider_dispute_id text primary key check (provider_dispute_id ~ '^disp_[A-Za-z0-9]+$'),
  quote_id uuid not null references public.billing_paid_upgrade_intents(quote_id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  provider_order_id text not null check (provider_order_id ~ '^order_[A-Za-z0-9]+$'),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default clock_timestamp()
);
create index billing_paid_upgrade_disputes_quote_idx on public.billing_paid_upgrade_disputes(quote_id);

create table public.billing_paid_upgrade_dispute_observations (
  id uuid primary key default gen_random_uuid(),
  provider_dispute_id text not null references public.billing_paid_upgrade_disputes(provider_dispute_id),
  status text not null check (status in ('open','under_review','action_required','won','lost','closed','accepted')),
  phase text not null check (phase in ('fraud','retrieval','chargeback','pre_arbitration','arbitration')),
  amount_paise integer not null check (amount_paise > 0),
  amount_deducted_paise integer check (amount_deducted_paise between 0 and amount_paise),
  observed_at timestamptz not null default clock_timestamp()
);
create unique index billing_paid_upgrade_dispute_observation_key
  on public.billing_paid_upgrade_dispute_observations(
    provider_dispute_id,status,phase,amount_paise,(coalesce(amount_deducted_paise,-1))
  );
alter table public.billing_paid_upgrade_refunds enable row level security;
alter table public.billing_paid_upgrade_disputes enable row level security;
alter table public.billing_paid_upgrade_dispute_observations enable row level security;
revoke all on public.billing_paid_upgrade_refunds, public.billing_paid_upgrade_disputes,
  public.billing_paid_upgrade_dispute_observations from public, anon, authenticated, service_role;
grant select on public.billing_paid_upgrade_refunds, public.billing_paid_upgrade_disputes,
  public.billing_paid_upgrade_dispute_observations to service_role;

-- The caller has verified the payment, provider order and exact link. Lock
-- the parent before recording a capture missing from the local ledger or
-- changing review state, using the same serialization as plan application.
create function public.lock_paid_upgrade_adjustment(
  p_quote uuid, p_link text, p_order text, p_payment text, p_total integer, p_currency text,
  p_payment_created timestamptz, p_link_updated timestamptz
) returns public.billing_paid_upgrade_intents
language plpgsql set search_path = '' as $$
declare
  q public.billing_paid_upgrade_quotes%rowtype;
  s public.billing_subscriptions%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
begin
  select * into strict q from public.billing_paid_upgrade_quotes where id = p_quote;
  select * into strict s from public.billing_subscriptions where id = q.subscription_id for update;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id and subscription_id = s.id;
  if i.proration_bound_at is null or p_link is distinct from i.proration_link_id
     or coalesce(p_order,'') !~ '^order_[A-Za-z0-9]+$' or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$'
     or p_total is distinct from q.total_paise or p_currency is distinct from q.currency then
    raise exception 'paid_upgrade_adjustment_target_mismatch';
  end if;
  if i.proration_outcome = 'captured' then
    if p_order is distinct from i.proration_order_id or p_payment is distinct from i.proration_payment_id then
      raise exception 'paid_upgrade_adjustment_target_mismatch';
    end if;
  else
    if p_payment_created is null or p_link_updated is null or p_payment_created < i.proration_provider_created_at
       or p_payment_created > p_link_updated or p_link_updated > clock_timestamp() then
      raise exception 'paid_upgrade_adjustment_target_mismatch';
    end if;
    if i.proration_outcome is null then
      i := public.record_paid_upgrade_proration_capture(q.id,s.brand_id,q.owner_user_id,p_link,p_payment,p_order,
        p_total,p_currency,p_payment_created,p_link_updated);
    end if;
  end if;
  return i;
end $$;

create function public.mark_paid_upgrade_financial_review(p_quote uuid, p_reason text, p_refunded integer)
returns void
language sql set search_path = '' as $$
  update public.billing_paid_upgrade_intents i
    set proration_financial_review_at = coalesce(i.proration_financial_review_at,clock_timestamp()),
        proration_financial_review_reason = coalesce(i.proration_financial_review_reason,p_reason),
        proration_provider_refunded_paise = greatest(i.proration_provider_refunded_paise,p_refunded),
        recovery_next_at = case when i.proration_financial_review_at is null then clock_timestamp() else i.recovery_next_at end,
        recovery_review_at = case when i.proration_financial_review_at is null and i.applied_at is null
          and i.paid_handoff_candidate_closed_at is null then null else i.recovery_review_at end
    where i.quote_id = p_quote;
$$;

create function public.record_verified_paid_upgrade_refund(
  p_quote uuid, p_link text, p_order text, p_payment text, p_total integer, p_currency text,
  p_payment_created timestamptz, p_link_updated timestamptz,
  p_refund text, p_refund_amount integer, p_provider_refunded integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.billing_paid_upgrade_refunds%rowtype;
  recorded_total bigint;
begin
  perform public.lock_paid_upgrade_adjustment(p_quote,p_link,p_order,p_payment,p_total,p_currency,p_payment_created,p_link_updated);
  if coalesce(p_refund,'') !~ '^rfnd_[A-Za-z0-9]+$' or p_refund_amount is null or p_refund_amount <= 0
     or p_provider_refunded is null or p_provider_refunded < p_refund_amount or p_provider_refunded > p_total then
    raise exception 'paid_upgrade_refund_evidence_mismatch';
  end if;
  select * into existing from public.billing_paid_upgrade_refunds where provider_refund_id = p_refund;
  if found then
    if existing.quote_id is distinct from p_quote or existing.provider_payment_id is distinct from p_payment
       or existing.provider_order_id is distinct from p_order or existing.amount_paise is distinct from p_refund_amount
       or existing.currency is distinct from p_currency then raise exception 'paid_upgrade_refund_identity_conflict'; end if;
    perform public.mark_paid_upgrade_financial_review(p_quote,'refund',p_provider_refunded);
    return 'already_recorded';
  end if;
  select coalesce(sum(amount_paise),0) into recorded_total from public.billing_paid_upgrade_refunds
    where quote_id = p_quote and provider_payment_id = p_payment;
  if recorded_total + p_refund_amount > p_provider_refunded then
    raise exception 'paid_upgrade_refund_total_exceeds_evidence';
  end if;
  insert into public.billing_paid_upgrade_refunds(provider_refund_id,quote_id,provider_payment_id,provider_order_id,amount_paise,currency)
    values(p_refund,p_quote,p_payment,p_order,p_refund_amount,p_currency);
  perform public.mark_paid_upgrade_financial_review(p_quote,'refund',p_provider_refunded);
  return 'recorded';
end $$;

-- Razorpay's cumulative payment field can change while a refund is still
-- pending. Fence the upgrade immediately without claiming a processed refund.
create function public.record_paid_upgrade_refund_observation(
  p_quote uuid, p_link text, p_order text, p_payment text, p_total integer, p_currency text,
  p_payment_created timestamptz, p_link_updated timestamptz, p_provider_refunded integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare i public.billing_paid_upgrade_intents%rowtype;
begin
  perform public.lock_paid_upgrade_adjustment(p_quote,p_link,p_order,p_payment,p_total,p_currency,p_payment_created,p_link_updated);
  if p_provider_refunded is null or p_provider_refunded <= 0 or p_provider_refunded > p_total then
    raise exception 'paid_upgrade_refund_evidence_mismatch';
  end if;
  perform public.mark_paid_upgrade_financial_review(p_quote,'refund',p_provider_refunded);
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = p_quote;
  return i;
end $$;

create function public.record_verified_paid_upgrade_dispute(
  p_quote uuid, p_link text, p_order text, p_payment text, p_total integer, p_currency text,
  p_payment_created timestamptz, p_link_updated timestamptz,
  p_dispute text, p_status text, p_phase text, p_amount integer, p_deducted integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.billing_paid_upgrade_disputes%rowtype;
  inserted boolean;
begin
  perform public.lock_paid_upgrade_adjustment(p_quote,p_link,p_order,p_payment,p_total,p_currency,p_payment_created,p_link_updated);
  if coalesce(p_dispute,'') !~ '^disp_[A-Za-z0-9]+$' or p_amount is null or p_amount <= 0 or p_amount > p_total
     or p_deducted < 0 or p_deducted > p_amount then raise exception 'paid_upgrade_dispute_evidence_mismatch'; end if;
  insert into public.billing_paid_upgrade_disputes(provider_dispute_id,quote_id,provider_payment_id,provider_order_id,currency)
    values(p_dispute,p_quote,p_payment,p_order,p_currency) on conflict (provider_dispute_id) do nothing;
  select * into strict existing from public.billing_paid_upgrade_disputes where provider_dispute_id = p_dispute;
  if existing.quote_id is distinct from p_quote or existing.provider_payment_id is distinct from p_payment
     or existing.provider_order_id is distinct from p_order or existing.currency is distinct from p_currency then
    raise exception 'paid_upgrade_dispute_identity_conflict';
  end if;
  insert into public.billing_paid_upgrade_dispute_observations(provider_dispute_id,status,phase,amount_paise,amount_deducted_paise)
    values(p_dispute,p_status,p_phase,p_amount,p_deducted) on conflict do nothing;
  inserted := found;
  -- A win with a verified zero deduction is audit evidence. It does not
  -- clear a review already opened by an earlier adverse observation.
  if p_status <> 'won' or p_deducted is distinct from 0 then
    perform public.mark_paid_upgrade_financial_review(p_quote,'dispute',0);
  end if;
  return case when inserted then 'recorded' else 'already_recorded' end;
end $$;

revoke all on function
  public.lock_paid_upgrade_adjustment(uuid,text,text,text,integer,text,timestamptz,timestamptz),
  public.mark_paid_upgrade_financial_review(uuid,text,integer),
  public.record_verified_paid_upgrade_refund(uuid,text,text,text,integer,text,timestamptz,timestamptz,text,integer,integer),
  public.record_paid_upgrade_refund_observation(uuid,text,text,text,integer,text,timestamptz,timestamptz,integer),
  public.record_verified_paid_upgrade_dispute(uuid,text,text,text,integer,text,timestamptz,timestamptz,text,text,text,integer,integer)
from public, anon, authenticated, service_role;
grant execute on function
  public.record_verified_paid_upgrade_refund(uuid,text,text,text,integer,text,timestamptz,timestamptz,text,integer,integer),
  public.record_paid_upgrade_refund_observation(uuid,text,text,text,integer,text,timestamptz,timestamptz,integer),
  public.record_verified_paid_upgrade_dispute(uuid,text,text,text,integer,text,timestamptz,timestamptz,text,text,text,integer,integer)
to service_role;

create or replace function public.assert_paid_upgrade_applicable(
  s public.billing_subscriptions, q public.billing_paid_upgrade_quotes,
  i public.billing_paid_upgrade_intents, action_at timestamptz
) returns void language plpgsql set search_path = '' as $$
begin
  if i.proration_financial_review_at is not null or i.paid_handoff_hold_at is not null or i.applied_at is not null or i.abort_requested_at is not null or i.closed_unstarted_at is not null
     or i.proration_outcome is distinct from 'captured' or i.proration_payment_id is null
     or i.proration_outcome_at >= i.proration_expires_at or i.proration_partial_review_at is not null
     or i.mandate_authorization_verified_at is null or i.predecessor_pause_verified_at is null
     or s.provider_subscription_id is distinct from q.provider_subscription_id
     or s.paid_until is distinct from q.period_end or action_at >= q.period_end
     or s.plan_version is distinct from q.current_plan_version or s.amount_paise is distinct from q.current_amount_paise
     or s.currency is distinct from q.currency or s.cancel_requested_at is not null
     or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
     or not exists (
       select 1 from public.billing_subscription_payments p
       where p.subscription_id = s.id and p.payment_id = q.source_payment_id
         and p.provider_subscription_id = q.provider_subscription_id and p.amount_paise = q.current_amount_paise
         and p.period_start = q.period_start and p.period_end = q.period_end
     )
     or exists (select 1 from public.billing_mandate_replacements
       where subscription_id = s.id and activated_at is null and closed_at is null)
  then raise exception 'paid_upgrade_application_requires_review'; end if;
end $$;

create or replace function public.hold_unapplicable_paid_upgrade(p_quote uuid, p_brand text, p_owner text)
returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  reason text;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  if i.applied_at is not null or i.paid_handoff_hold_at is not null
     or i.closed_aborted_at is not null or i.closed_unstarted_at is not null then return i; end if;
  action_at := clock_timestamp();
  if i.proration_partial_review_at is not null then
    reason := 'partial_payment';
  elsif i.proration_outcome = 'captured' then
    reason := case
      when i.proration_financial_review_at is not null then 'financial_review'
      when s.cancel_requested_at is not null then 'customer_cancelled'
      when i.abort_requested_at is not null then 'paid_abort'
      when i.proration_outcome_at >= i.proration_expires_at then 'late_capture'
      when s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required then 'financial_review'
      when q.period_end <= action_at + interval '1 minute' and i.retirement_started_at is null then 'handoff_window_elapsed'
      when q.period_end <= action_at then 'handoff_window_elapsed'
    end;
  end if;
  if reason is null then return i; end if;
  update public.billing_paid_upgrade_intents
    set paid_handoff_hold_at = action_at, paid_handoff_hold_reason = reason
    where quote_id = q.id returning * into i;
  return i;
end $$;
