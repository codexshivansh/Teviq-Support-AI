alter table public.ai_wallet_recharges
  add column refund_reversed_at timestamptz,
  add constraint wallet_recharge_refund_requires_paid
    check (refund_reversed_at is null or (status = 'paid' and paid_at is not null and refund_reversed_at >= paid_at));

create table public.ai_wallet_recharge_refund_reversals (
  recharge_id uuid primary key references public.ai_wallet_recharges(id),
  original_credit_id uuid not null unique references public.ai_credit_ledger(id),
  reversal_credit_id uuid not null unique references public.ai_credit_ledger(id),
  operator_user_id text not null check (length(btrim(operator_user_id)) between 1 and 128),
  currency text not null check (currency = 'INR'),
  gross_refunded_paise bigint not null check (gross_refunded_paise > 0),
  principal_subpaise bigint not null check (principal_subpaise > 0),
  applied_at timestamptz not null default clock_timestamp()
);

create table public.ai_wallet_recharge_disputes (
  provider_dispute_id text primary key check (provider_dispute_id ~ '^disp_[A-Za-z0-9]+$'),
  recharge_id uuid not null references public.ai_wallet_recharges(id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  amount_paise bigint not null check (amount_paise > 0),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default clock_timestamp()
);
create index wallet_recharge_disputes_by_recharge on public.ai_wallet_recharge_disputes(recharge_id);
create table public.ai_wallet_recharge_dispute_observations (
  id bigint generated always as identity primary key,
  provider_dispute_id text not null references public.ai_wallet_recharge_disputes(provider_dispute_id),
  status text not null check (status in ('open','under_review','action_required','won','lost','closed','accepted')),
  phase text not null check (phase in ('fraud','retrieval','chargeback','pre_arbitration','arbitration')),
  amount_deducted_paise bigint check (amount_deducted_paise >= 0),
  recorded_at timestamptz not null default clock_timestamp(),
  unique nulls not distinct (provider_dispute_id,status,phase,amount_deducted_paise)
);

alter table public.ai_wallet_recharge_refund_reversals enable row level security;
alter table public.ai_wallet_recharge_disputes enable row level security;
alter table public.ai_wallet_recharge_dispute_observations enable row level security;
revoke all on public.ai_wallet_recharge_refund_reversals, public.ai_wallet_recharge_disputes,
  public.ai_wallet_recharge_dispute_observations from public,anon,authenticated,service_role;
grant select on public.ai_wallet_recharge_refund_reversals, public.ai_wallet_recharge_disputes,
  public.ai_wallet_recharge_dispute_observations to service_role;

-- Serialize setting the hold with wallet-funded AI reservations. The
-- provider review does not invalidate already-funded in-flight work.
create function public.lock_wallet_account_for_recharge_review()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.review_required and not old.review_required and old.status = 'paid' then
    perform 1 from public.ai_credit_accounts where brand_id = new.brand_id for update;
  end if;
  return new;
end $$;
revoke all on function public.lock_wallet_account_for_recharge_review() from public,anon,authenticated;
create trigger lock_wallet_account_for_recharge_review
  before update of review_required on public.ai_wallet_recharges
  for each row execute function public.lock_wallet_account_for_recharge_review();

create function public.record_verified_wallet_recharge_dispute(
  p_recharge uuid, p_order text, p_payment text, p_dispute text, p_gross bigint, p_amount bigint,
  p_currency text, p_status text, p_phase text, p_deducted bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  evidence public.ai_wallet_recharge_disputes%rowtype;
begin
  select * into r from public.ai_wallet_recharges where id = p_recharge for update;
  if not found or r.status not in ('order_created','paid') or r.provider_order_id is distinct from p_order
    or (r.provider_payment_id is not null and r.provider_payment_id is distinct from p_payment) then
    return 'not_applicable';
  end if;
  if p_order is null or p_gross is distinct from r.total_paise or p_currency is distinct from r.currency
    or p_amount is null or p_amount <= 0 or p_amount > p_gross
    or (p_deducted is not null and (p_deducted < 0 or p_deducted > p_amount)) then
    raise exception 'wallet_recharge_dispute_evidence_mismatch';
  end if;

  insert into public.ai_wallet_recharge_disputes(provider_dispute_id,recharge_id,provider_payment_id,amount_paise,currency)
    values(p_dispute,p_recharge,p_payment,p_amount,p_currency) on conflict do nothing;
  select * into strict evidence from public.ai_wallet_recharge_disputes where provider_dispute_id = p_dispute;
  if (evidence.recharge_id,evidence.provider_payment_id,evidence.amount_paise,evidence.currency)
    is distinct from (p_recharge,p_payment,p_amount,p_currency) then raise exception 'wallet_recharge_dispute_identity_conflict'; end if;

  insert into public.ai_wallet_recharge_dispute_observations(provider_dispute_id,status,phase,amount_deducted_paise)
    values(p_dispute,p_status,p_phase,p_deducted) on conflict do nothing;
  if not found then return 'already_recorded'; end if;
  if p_status not in ('won','closed') or p_deducted is distinct from 0 then
    update public.ai_wallet_recharges set review_required=true, review_reason='verified_recharge_dispute',
      updated_at=clock_timestamp() where id=p_recharge and not review_required;
  end if;
  return 'recorded';
end $$;

-- Reconcile only the principal actually credited for a verified full refund.
-- The gateway's tax and gross refunds remain separate from the wallet ledger.
create function public.reverse_verified_full_wallet_recharge_refund(
  p_recharge uuid, p_brand text, p_order text, p_payment text, p_currency text, p_gross bigint, p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  original public.ai_credit_ledger%rowtype;
  principal bigint;
  available bigint;
  refunded numeric;
  reversal_id uuid;
  applied timestamptz;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_recharge_refund_operator_invalid';
  end if;
  select * into r from public.ai_wallet_recharges where id = p_recharge and brand_id = p_brand for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'paid' then return 'review_required'; end if;
  if p_order is null or p_payment is null or p_order is distinct from r.provider_order_id
    or p_payment is distinct from r.provider_payment_id or p_currency is distinct from r.currency
    or p_gross is distinct from r.total_paise then raise exception 'wallet_recharge_refund_reversal_identity_mismatch'; end if;
  if r.refund_reversed_at is not null then return 'already_reversed'; end if;
  if not r.review_required then return 'review_required'; end if;
  if exists (select 1 from public.ai_wallet_recharge_disputes where recharge_id=p_recharge) then
    return 'dispute_requires_review';
  end if;
  select coalesce(sum(amount_paise),0) into refunded from public.ai_wallet_refund_events
    where recharge_id=p_recharge and provider_payment_id=p_payment and currency=p_currency;
  if refunded <> r.total_paise then return 'incomplete_processed_refunds'; end if;

  select available_subpaise into strict available from public.ai_credit_accounts where brand_id=p_brand for update;
  select * into strict original from public.ai_credit_ledger where brand_id=p_brand and reference='recharge:'||p_recharge;
  principal := r.net_paise * 10000;
  if original.entry_type <> 'deposit' or original.amount_subpaise <> principal then
    raise exception 'wallet_recharge_refund_reversal_deposit_mismatch';
  end if;
  if available < principal then return 'insufficient_available_credit'; end if;

  reversal_id := gen_random_uuid();
  applied := clock_timestamp();
  insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
    values(reversal_id,p_brand,'refund',-principal,'recharge-refund:'||p_recharge);
  update public.ai_credit_accounts set available_subpaise=available-principal where brand_id=p_brand;
  insert into public.ai_wallet_recharge_refund_reversals
    (recharge_id,original_credit_id,reversal_credit_id,operator_user_id,currency,gross_refunded_paise,principal_subpaise,applied_at)
    values(p_recharge,original.id,reversal_id,p_operator,p_currency,p_gross,principal,applied);
  update public.ai_wallet_recharges set refund_reversed_at=applied, review_required=false, review_reason=null,
    updated_at=applied where id=p_recharge;
  return 'reversed';
end $$;

revoke all on function public.record_verified_wallet_recharge_dispute(uuid,text,text,text,bigint,bigint,text,text,text,bigint),
  public.reverse_verified_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text) from public,anon,authenticated;
grant execute on function public.record_verified_wallet_recharge_dispute(uuid,text,text,text,bigint,bigint,text,text,text,bigint),
  public.reverse_verified_full_wallet_recharge_refund(uuid,text,text,text,text,bigint,text) to service_role;
