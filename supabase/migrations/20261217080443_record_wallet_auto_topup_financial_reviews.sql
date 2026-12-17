alter table public.ai_wallet_auto_topup_reservations
  add column financial_review_at timestamptz,
  add column financial_review_reason text,
  add constraint auto_topup_financial_review_consistent check (
    (financial_review_at is null and financial_review_reason is null)
    or (financial_review_at is not null and financial_review_reason is not null
      and financial_review_reason in ('processed_refund','payment_dispute'))
  );
create index ai_wallet_auto_topup_financial_review_by_brand
  on public.ai_wallet_auto_topup_reservations(brand_id) where financial_review_at is not null and completed_at is not null;

create table public.ai_wallet_auto_topup_adjustments (
  provider_id text primary key,
  reservation_id uuid not null references public.ai_wallet_auto_topup_reservations(id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  currency text not null check (currency = 'INR'),
  kind text not null check (
    (kind = 'refund' and provider_id ~ '^rfnd_[A-Za-z0-9]+$')
    or (kind = 'dispute' and provider_id ~ '^disp_[A-Za-z0-9]+$')
  ),
  amount_paise bigint not null check (amount_paise > 0),
  recorded_at timestamptz not null default clock_timestamp()
);
create index auto_topup_adjustments_reservation on public.ai_wallet_auto_topup_adjustments(reservation_id, provider_payment_id);
create table public.ai_wallet_auto_topup_dispute_observations (
  id bigint generated always as identity primary key,
  provider_dispute_id text not null references public.ai_wallet_auto_topup_adjustments(provider_id),
  status text not null check (status in ('open','under_review','action_required','won','lost','closed','accepted')),
  phase text not null check (phase in ('fraud','retrieval','chargeback','pre_arbitration','arbitration')),
  amount_deducted_paise bigint check (amount_deducted_paise >= 0),
  recorded_at timestamptz not null default clock_timestamp(),
  unique nulls not distinct (provider_dispute_id, status, phase, amount_deducted_paise)
);
alter table public.ai_wallet_auto_topup_adjustments enable row level security;
alter table public.ai_wallet_auto_topup_dispute_observations enable row level security;
revoke all on public.ai_wallet_auto_topup_adjustments, public.ai_wallet_auto_topup_dispute_observations
  from public, anon, authenticated, service_role;
grant select on public.ai_wallet_auto_topup_adjustments, public.ai_wallet_auto_topup_dispute_observations to service_role;

-- Only independently verified provider evidence may enter this mutation. The
-- subscription and reservation locks serialize posting, review and dispatch.
-- The wallet account lock serializes a newly recorded hold with funded usage.
create function public.record_verified_wallet_auto_topup_adjustment(
  p_id uuid, p_brand text, p_order text, p_payment text, p_total bigint, p_currency text,
  p_provider_id text, p_kind text, p_amount bigint, p_cumulative_refunded bigint,
  p_dispute_status text, p_dispute_phase text, p_amount_deducted bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_auto_topup_reservations%rowtype;
  adjustment public.ai_wallet_auto_topup_adjustments%rowtype;
  refund_total numeric;
  inserted boolean;
  review_reason text;
begin
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict r from public.ai_wallet_auto_topup_reservations where id = p_id and brand_id = p_brand for update;
  if r.provider_payment_id is not null and r.provider_payment_id is distinct from p_payment then
    return 'different_posted_payment';
  end if;
  if r.dispatch_claimed_at is null or p_order is null or p_order is distinct from r.provider_order_id
    or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$'
    or p_total is distinct from r.total_paise or p_currency is distinct from r.currency
    or p_amount is null or p_amount <= 0 or p_amount > r.total_paise then
    raise exception 'wallet_auto_topup_adjustment_evidence_mismatch';
  end if;

  if p_kind = 'refund' then
    if p_cumulative_refunded is null or p_cumulative_refunded < p_amount or p_cumulative_refunded > r.total_paise
      or p_dispute_status is not null or p_dispute_phase is not null or p_amount_deducted is not null then
      raise exception 'wallet_auto_topup_refund_evidence_mismatch';
    end if;
    review_reason := 'processed_refund';
  elsif p_kind = 'dispute' then
    if p_cumulative_refunded is not null or p_amount_deducted < 0 or p_amount_deducted > p_amount then
      raise exception 'wallet_auto_topup_dispute_evidence_mismatch';
    end if;
    if p_dispute_status is distinct from 'won' or p_amount_deducted is distinct from 0 then
      review_reason := 'payment_dispute';
    end if;
  else
    raise exception 'wallet_auto_topup_invalid_adjustment_kind';
  end if;

  perform 1 from public.ai_credit_accounts where brand_id = p_brand for update;
  insert into public.ai_wallet_auto_topup_adjustments(provider_id,reservation_id,provider_payment_id,currency,kind,amount_paise)
    values(p_provider_id,p_id,p_payment,p_currency,p_kind,p_amount) on conflict(provider_id) do nothing;
  inserted := found;
  select * into strict adjustment from public.ai_wallet_auto_topup_adjustments where provider_id = p_provider_id;
  if (adjustment.reservation_id,adjustment.provider_payment_id,adjustment.currency,adjustment.kind,adjustment.amount_paise)
    is distinct from (p_id,p_payment,p_currency,p_kind,p_amount) then
    raise exception 'wallet_auto_topup_adjustment_identity_conflict';
  end if;
  if p_kind = 'refund' and inserted then
    select coalesce(sum(amount_paise),0) into refund_total
      from public.ai_wallet_auto_topup_adjustments
      where reservation_id = p_id and provider_payment_id = p_payment and kind = 'refund';
    if refund_total > p_cumulative_refunded then raise exception 'wallet_auto_topup_refunds_exceed_evidence'; end if;
  elsif p_kind = 'dispute' then
    insert into public.ai_wallet_auto_topup_dispute_observations(provider_dispute_id,status,phase,amount_deducted_paise)
      values(p_provider_id,p_dispute_status,p_dispute_phase,p_amount_deducted) on conflict do nothing;
    inserted := found;
  end if;
  if review_reason is not null then
    update public.ai_wallet_auto_topup_reservations
      set financial_review_at = clock_timestamp(), financial_review_reason = review_reason
      where id = p_id and financial_review_at is null;
  end if;
  return case when inserted then 'recorded' else 'already_recorded' end;
end $$;

-- Spending and settlement share the wallet account lock. Existing included
-- tokens and previously committed reservations keep their original treatment.
create or replace function public.guard_disputed_wallet_reservation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.credit_reserved_subpaise > 0 and (
    exists (select 1 from public.ai_wallet_recharges where brand_id = new.brand_id and status = 'paid' and review_required)
    or exists (select 1 from public.ai_wallet_auto_topup_reservations
      where brand_id = new.brand_id and completed_at is not null and financial_review_at is not null)
  ) then raise exception 'wallet_review_hold'; end if;
  return new;
end $$;

-- Capture's credit and completion update are one transaction, so raising here
-- rolls back the credit too. Historical captured payments are never rewritten.
create function public.guard_wallet_auto_topup_financial_review()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.dispatch_claimed_at is distinct from old.dispatch_claimed_at then
    if exists (select 1 from public.ai_wallet_auto_topup_reservations where brand_id = new.brand_id
      and completed_at is not null and financial_review_at is not null) then raise exception 'wallet_review_hold'; end if;
  elsif new.completed_at is distinct from old.completed_at and old.financial_review_at is not null then
    raise exception 'wallet_review_hold';
  end if;
  return new;
end $$;
create trigger guard_wallet_auto_topup_financial_review
before insert or update of dispatch_claimed_at, completed_at on public.ai_wallet_auto_topup_reservations
for each row execute function public.guard_wallet_auto_topup_financial_review();

revoke all on function public.guard_wallet_auto_topup_financial_review() from public, anon, authenticated, service_role;
revoke all on function public.guard_disputed_wallet_reservation() from public, anon, authenticated, service_role;
revoke all on function public.record_verified_wallet_auto_topup_adjustment(uuid,text,text,text,bigint,text,text,text,bigint,bigint,text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.record_verified_wallet_auto_topup_adjustment(uuid,text,text,text,bigint,text,text,text,bigint,bigint,text,text,bigint)
  to service_role;
