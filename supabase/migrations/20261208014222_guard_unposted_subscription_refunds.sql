create table public.billing_unposted_subscription_refunds (
  provider_refund_id text primary key check (provider_refund_id ~ '^rfnd_[A-Za-z0-9]+$'),
  subscription_id uuid not null references public.billing_subscriptions(id),
  provider_subscription_id text not null check (provider_subscription_id ~ '^sub_[A-Za-z0-9]+$'),
  payment_id text not null check (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  invoice_id text not null check (invoice_id ~ '^inv_[A-Za-z0-9]+$'),
  amount_paise integer not null check (amount_paise > 0),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default now()
);
create index billing_unposted_subscription_refunds_invoice_idx
  on public.billing_unposted_subscription_refunds(subscription_id, invoice_id, payment_id);
alter table public.billing_unposted_subscription_refunds enable row level security;
revoke all on public.billing_unposted_subscription_refunds from public, anon, authenticated, service_role;
grant select on public.billing_unposted_subscription_refunds to service_role;

create function public.record_unposted_subscription_refund(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_refund text, p_payment_amount integer,
  p_refund_amount integer, p_currency text, p_cumulative_refunded integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  replacement public.billing_mandate_replacements%rowtype;
  existing public.billing_unposted_subscription_refunds%rowtype;
  expected_amount integer;
  recorded_total bigint;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if exists (select 1 from public.billing_subscription_payments where payment_id = p_payment) then
    return 'payment_already_posted';
  end if;
  expected_amount := s.amount_paise;
  if s.provider_subscription_id is distinct from p_provider then
    select * into replacement from public.billing_mandate_replacements
      where subscription_id = p_id and provider_subscription_id = p_provider
        and activated_at is null and closed_at is null for update;
    if not found then raise exception 'unposted_refund_mandate_changed'; end if;
    expected_amount := coalesce((replacement.reactivation_plan->>'amount_paise')::integer, expected_amount);
  end if;
  if expected_amount is distinct from p_payment_amount or s.currency is distinct from p_currency or
    p_refund_amount is null or p_refund_amount <= 0 or p_cumulative_refunded is null or
    p_cumulative_refunded < p_refund_amount or p_cumulative_refunded > p_payment_amount
  then raise exception 'unposted_subscription_refund_evidence_mismatch'; end if;

  select * into existing from public.billing_unposted_subscription_refunds where provider_refund_id = p_refund;
  if found then
    if existing.subscription_id is distinct from p_id or existing.provider_subscription_id is distinct from p_provider or
       existing.payment_id is distinct from p_payment or existing.invoice_id is distinct from p_invoice or
       existing.amount_paise is distinct from p_refund_amount or existing.currency is distinct from p_currency
    then raise exception 'unposted_subscription_refund_identity_conflict'; end if;
    return 'already_recorded';
  end if;

  select coalesce(sum(amount_paise), 0) into recorded_total from public.billing_unposted_subscription_refunds
    where subscription_id = p_id and invoice_id = p_invoice and payment_id = p_payment;
  if recorded_total + p_refund_amount > p_cumulative_refunded then
    raise exception 'unposted_subscription_refund_total_exceeds_evidence';
  end if;
  insert into public.billing_unposted_subscription_refunds(provider_refund_id, subscription_id,
    provider_subscription_id, payment_id, invoice_id, amount_paise, currency)
    values (p_refund, p_id, p_provider, p_payment, p_invoice, p_refund_amount, p_currency);
  update public.billing_subscriptions set subscription_refund_review_required = true where id = p_id;
  return 'recorded';
end
$$;

create function public.guard_unposted_subscription_refund()
returns trigger language plpgsql set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions where id = new.subscription_id for update;
  if exists (select 1 from public.billing_unposted_subscription_refunds
    where subscription_id = new.subscription_id and invoice_id = new.invoice_id and payment_id = new.payment_id)
  then raise exception 'subscription_payment_refund_pending_review'; end if;
  return new;
end
$$;
create trigger guard_unposted_subscription_refund before insert on public.billing_subscription_payments
  for each row execute function public.guard_unposted_subscription_refund();
revoke all on function public.guard_unposted_subscription_refund() from public, anon, authenticated;
revoke all on function public.record_unposted_subscription_refund(uuid,text,text,text,text,integer,integer,text,integer)
  from public, anon, authenticated;
grant execute on function public.record_unposted_subscription_refund(uuid,text,text,text,text,integer,integer,text,integer)
  to service_role;
