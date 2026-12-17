alter table public.ai_wallet_auto_topup_reservations
  add column financial_resolved_at timestamptz,
  add constraint auto_topup_financial_resolution_consistent check (
    financial_resolved_at is null or (financial_review_at is not null and completed_at is not null
      and financial_resolved_at >= financial_review_at)
  );

create table public.ai_wallet_auto_topup_refund_reversals (
  reservation_id uuid primary key references public.ai_wallet_auto_topup_reservations(id),
  original_credit_id uuid not null unique references public.ai_credit_ledger(id),
  reversal_credit_id uuid not null unique references public.ai_credit_ledger(id),
  operator_user_id text not null check (length(btrim(operator_user_id)) between 1 and 128),
  currency text not null check (currency = 'INR'),
  gross_refunded_paise bigint not null check (gross_refunded_paise > 0),
  principal_subpaise bigint not null check (principal_subpaise > 0),
  applied_at timestamptz not null default clock_timestamp()
);
alter table public.ai_wallet_auto_topup_refund_reversals enable row level security;
revoke all on public.ai_wallet_auto_topup_refund_reversals from public, anon, authenticated, service_role;
grant select on public.ai_wallet_auto_topup_refund_reversals to service_role;

-- Apply a ledger reversal only for a refund that the provider has already
-- processed in full. Reserve and settle AI usage under the same account lock.
create function public.reverse_verified_full_wallet_auto_topup_refund(
  p_id uuid, p_brand text, p_order text, p_payment text, p_currency text,
  p_gross_refunded_paise bigint, p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_auto_topup_reservations%rowtype;
  credit public.ai_credit_ledger%rowtype;
  reversal_id uuid;
  available bigint;
  principal bigint;
  refund_total numeric;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_auto_topup_invalid_refund_operator';
  end if;
  perform 1 from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict r from public.ai_wallet_auto_topup_reservations where id = p_id and brand_id = p_brand for update;
  if r.completed_at is null or r.financial_review_at is null then return 'review_required'; end if;
  if p_order is distinct from r.provider_order_id or p_payment is distinct from r.provider_payment_id
    or p_currency is distinct from r.currency or p_gross_refunded_paise is distinct from r.total_paise then
    raise exception 'wallet_auto_topup_refund_reversal_identity_mismatch';
  end if;
  if exists (select 1 from public.ai_wallet_auto_topup_refund_reversals where reservation_id = p_id) then
    return 'already_reversed';
  end if;
  if exists (select 1 from public.ai_wallet_auto_topup_adjustments where reservation_id = p_id and kind = 'dispute') then
    return 'dispute_requires_review';
  end if;

  select coalesce(sum(amount_paise),0) into refund_total
    from public.ai_wallet_auto_topup_adjustments where reservation_id = p_id
      and provider_payment_id = p_payment and currency = p_currency and kind = 'refund';
  if refund_total <> r.total_paise then return 'incomplete_processed_refunds'; end if;

  select available_subpaise into strict available from public.ai_credit_accounts where brand_id = p_brand for update;
  select * into strict credit from public.ai_credit_ledger where brand_id = p_brand and reference = 'auto-topup:' || p_id;
  principal := r.net_paise * 10000;
  if credit.entry_type <> 'deposit' or credit.amount_subpaise <> principal then
    raise exception 'wallet_auto_topup_refund_reversal_deposit_mismatch';
  end if;
  if available < principal then return 'insufficient_available_credit'; end if;

  reversal_id := gen_random_uuid();
  insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
    values(reversal_id,p_brand,'refund',-principal,'auto-topup-refund:' || p_id);
  update public.ai_credit_accounts set available_subpaise = available - principal where brand_id = p_brand;
  insert into public.ai_wallet_auto_topup_refund_reversals
    (reservation_id,original_credit_id,reversal_credit_id,operator_user_id,currency,gross_refunded_paise,principal_subpaise)
    values(p_id,credit.id,reversal_id,p_operator,p_currency,p_gross_refunded_paise,principal);
  update public.ai_wallet_auto_topup_reservations set financial_resolved_at = clock_timestamp() where id = p_id;
  return 'reversed';
end $$;

revoke all on function public.reverse_verified_full_wallet_auto_topup_refund(uuid,text,text,text,text,bigint,text)
  from public, anon, authenticated;
grant execute on function public.reverse_verified_full_wallet_auto_topup_refund(uuid,text,text,text,text,bigint,text)
  to service_role;

-- A fresh adverse dispute can reopen a resolved refund review without another debit.
create or replace function public.record_verified_wallet_auto_topup_adjustment(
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
      set financial_review_at = clock_timestamp(), financial_review_reason = review_reason, financial_resolved_at = null
      where id = p_id and (financial_review_at is null
        or (p_kind = 'dispute' and inserted and financial_resolved_at is not null));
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
      where brand_id = new.brand_id and completed_at is not null and financial_review_at is not null and financial_resolved_at is null)
  ) then raise exception 'wallet_review_hold'; end if;
  return new;
end $$;

-- Capture's credit and completion update are one transaction, so raising here
-- rolls back the credit too. Historical captured payments are never rewritten.
create or replace function public.guard_wallet_auto_topup_financial_review()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' or new.dispatch_claimed_at is distinct from old.dispatch_claimed_at then
    if exists (select 1 from public.ai_wallet_auto_topup_reservations where brand_id = new.brand_id
      and completed_at is not null and financial_review_at is not null and financial_resolved_at is null) then raise exception 'wallet_review_hold'; end if;
  elsif new.completed_at is distinct from old.completed_at and old.financial_review_at is not null then
    raise exception 'wallet_review_hold';
  end if;
  return new;
end $$;
