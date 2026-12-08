alter table public.billing_subscriptions add column subscription_refund_review_required boolean not null default false;

create table public.billing_subscription_refund_events (
  provider_refund_id text primary key check (provider_refund_id ~ '^rfnd_[A-Za-z0-9]+$'),
  payment_id text not null references public.billing_subscription_payments(payment_id),
  amount_paise integer not null check (amount_paise > 0),
  currency text not null check (currency = 'INR'),
  recorded_at timestamptz not null default now()
);
create index billing_subscription_refund_events_payment_idx on public.billing_subscription_refund_events(payment_id);
alter table public.billing_subscription_refund_events enable row level security;
revoke all on public.billing_subscription_refund_events from public, anon, authenticated, service_role;
grant select on public.billing_subscription_refund_events to service_role;

create function public.record_verified_subscription_refund(
  p_refund text, p_payment text, p_invoice text, p_amount integer, p_currency text, p_cumulative_refunded integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  payment public.billing_subscription_payments%rowtype;
  existing public.billing_subscription_refund_events%rowtype;
  payment_currency text;
  recorded_total bigint;
begin
  select * into strict payment from public.billing_subscription_payments where payment_id = p_payment;
  select currency into strict payment_currency from public.billing_subscriptions where id = payment.subscription_id for update;
  if p_invoice is distinct from payment.invoice_id or p_currency is distinct from payment_currency
    or p_amount is null or p_amount <= 0 or p_cumulative_refunded is null
    or p_cumulative_refunded < p_amount or p_cumulative_refunded > payment.amount_paise
  then raise exception 'subscription_refund_evidence_mismatch'; end if;

  select * into existing from public.billing_subscription_refund_events where provider_refund_id = p_refund;
  if found then
    if existing.payment_id is distinct from p_payment or existing.amount_paise is distinct from p_amount
       or existing.currency is distinct from p_currency then raise exception 'subscription_refund_identity_conflict'; end if;
    return 'already_recorded';
  end if;

  select coalesce(sum(amount_paise),0) into recorded_total
    from public.billing_subscription_refund_events where payment_id = p_payment;
  if recorded_total + p_amount > p_cumulative_refunded then raise exception 'subscription_refund_total_exceeds_evidence'; end if;
  insert into public.billing_subscription_refund_events(provider_refund_id,payment_id,amount_paise,currency)
    values (p_refund,p_payment,p_amount,p_currency);
  update public.billing_subscriptions set subscription_refund_review_required = true where id = payment.subscription_id;
  return 'recorded';
end
$$;

revoke all on function public.record_verified_subscription_refund(text,text,text,integer,text,integer)
  from public, anon, authenticated;
grant execute on function public.record_verified_subscription_refund(text,text,text,integer,text,integer) to service_role;

create function public.guard_replacement_during_refund_review()
returns trigger language plpgsql set search_path = '' as $$
declare refund_review boolean;
begin
  if tg_op = 'UPDATE' and (new.activated_at is null or old.activated_at is not null) then return new; end if;
  select subscription_refund_review_required into strict refund_review
    from public.billing_subscriptions where id = new.subscription_id for update;
  if refund_review then raise exception 'subscription_refund_requires_review'; end if;
  return new;
end
$$;
create trigger guard_replacement_during_refund_review
  before insert or update of activated_at on public.billing_mandate_replacements
  for each row execute function public.guard_replacement_during_refund_review();
revoke all on function public.guard_replacement_during_refund_review() from public, anon, authenticated;
