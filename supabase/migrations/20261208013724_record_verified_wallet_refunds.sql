create table public.ai_wallet_refund_events (
  provider_refund_id text primary key check (provider_refund_id ~ '^rfnd_[A-Za-z0-9]+$'),
  recharge_id uuid not null references public.ai_wallet_recharges(id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]+$'),
  amount_paise bigint not null check (amount_paise > 0),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default now()
);
create index ai_wallet_refund_events_recharge_payment_idx
  on public.ai_wallet_refund_events(recharge_id, provider_payment_id);
alter table public.ai_wallet_refund_events enable row level security;
revoke all on public.ai_wallet_refund_events from public, anon, authenticated, service_role;
grant select on public.ai_wallet_refund_events to service_role;

create function public.record_verified_wallet_refund(
  p_recharge uuid, p_order text, p_payment text, p_refund text, p_payment_amount bigint,
  p_refund_amount bigint, p_currency text, p_cumulative_refunded bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  recharge public.ai_wallet_recharges%rowtype;
  existing public.ai_wallet_refund_events%rowtype;
  recorded_total numeric;
begin
  select * into recharge from public.ai_wallet_recharges where id = p_recharge for update;
  if not found or recharge.provider_order_id is distinct from p_order or
    recharge.status not in ('order_created', 'paid') or
    (recharge.provider_payment_id is not null and recharge.provider_payment_id is distinct from p_payment)
  then return 'not_applicable'; end if;
  if p_order is null or recharge.total_paise is distinct from p_payment_amount or
    recharge.currency is distinct from p_currency or p_refund_amount is null or p_refund_amount <= 0 or
    p_cumulative_refunded is null or p_cumulative_refunded < p_refund_amount or
    p_cumulative_refunded > recharge.total_paise
  then raise exception 'wallet_refund_evidence_mismatch'; end if;

  select * into existing from public.ai_wallet_refund_events where provider_refund_id = p_refund;
  if found then
    if existing.recharge_id is distinct from p_recharge or existing.provider_payment_id is distinct from p_payment or
      existing.amount_paise is distinct from p_refund_amount or existing.currency is distinct from p_currency
    then raise exception 'wallet_refund_identity_conflict'; end if;
    return 'already_recorded';
  end if;

  select coalesce(sum(amount_paise), 0) into recorded_total from public.ai_wallet_refund_events
    where recharge_id = p_recharge and provider_payment_id = p_payment;
  if recorded_total + p_refund_amount > p_cumulative_refunded then
    raise exception 'wallet_refund_total_exceeds_evidence';
  end if;
  insert into public.ai_wallet_refund_events(provider_refund_id, recharge_id, provider_payment_id, amount_paise, currency)
    values (p_refund, p_recharge, p_payment, p_refund_amount, p_currency);
  update public.ai_wallet_recharges set review_required = true, review_reason = 'processed_refund_webhook', updated_at = now()
    where id = p_recharge and not review_required;
  return 'recorded';
end
$$;

revoke all on function public.record_verified_wallet_refund(uuid,text,text,text,bigint,bigint,text,bigint)
  from public, anon, authenticated;
grant execute on function public.record_verified_wallet_refund(uuid,text,text,text,bigint,bigint,text,bigint)
  to service_role;
