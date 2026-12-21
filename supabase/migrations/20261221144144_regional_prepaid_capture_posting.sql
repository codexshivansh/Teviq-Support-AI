-- Frozen, reviewed quotes are provisioned separately from payment observations.
-- There is no quote writer, automatic collection or AI admission in this migration.
alter table teviq_billing_private.regional_credit_contract_reservations
  add constraint regional_contract_workspace_currency_key unique (brand_id, currency);

create table teviq_billing_private.regional_prepaid_orders (
  id uuid primary key,
  brand_id text not null,
  provider_order_id text not null unique check (provider_order_id ~ '^order_[A-Za-z0-9]{1,80}$'),
  price_version text not null,
  currency text not null,
  credit_tokens bigint not null check (credit_tokens > 0),
  net_minor bigint not null check (net_minor > 0),
  tax_minor bigint not null check (tax_minor >= 0),
  total_minor bigint not null check (total_minor <= 9007199254740991 and total_minor = net_minor::numeric + tax_minor),
  quote_evidence_reference text not null check (quote_evidence_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  foreign key (brand_id, currency) references teviq_billing_private.regional_credit_contract_reservations(brand_id, currency),
  check (
    (price_version = 'credit-recharge-inr-v2' and currency = 'INR'
      and net_minor = round(credit_tokens::numeric * 20000 / 1000000))
    or (price_version = 'credit-recharge-usd-v1' and currency = 'USD'
      and net_minor = round(credit_tokens::numeric * 399 / 1000000))
  )
);

-- Only independently authenticated capture delivery may supply this receipt.
-- The ingestion path will be added alongside regional webhook routing.
create table teviq_billing_private.regional_prepaid_capture_receipts (
  order_id uuid primary key references teviq_billing_private.regional_prepaid_orders(id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]{1,80}$'),
  provider_event_id text not null unique check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  received_at timestamptz not null default clock_timestamp()
);

create table teviq_billing_private.regional_prepaid_credits (
  order_id uuid primary key references teviq_billing_private.regional_prepaid_orders(id),
  provider_payment_id text not null unique check (provider_payment_id ~ '^pay_[A-Za-z0-9]{1,80}$'),
  posted_at timestamptz not null default clock_timestamp()
);

-- A verified refund or dispute holds the whole order for reconciliation.
-- A post-capture adjustment is retained alongside the original credit.
create table teviq_billing_private.regional_prepaid_adjustments (
  provider_event_id text primary key check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  order_id uuid not null references teviq_billing_private.regional_prepaid_orders(id),
  provider_payment_id text not null check (provider_payment_id ~ '^pay_[A-Za-z0-9]{1,80}$'),
  event_kind text not null check (event_kind in ('refund', 'dispute')),
  received_at timestamptz not null default clock_timestamp()
);
create index regional_prepaid_adjustments_order_idx
  on teviq_billing_private.regional_prepaid_adjustments (order_id);

alter table teviq_billing_private.regional_prepaid_orders enable row level security;
alter table teviq_billing_private.regional_prepaid_capture_receipts enable row level security;
alter table teviq_billing_private.regional_prepaid_credits enable row level security;
alter table teviq_billing_private.regional_prepaid_adjustments enable row level security;
revoke all on teviq_billing_private.regional_prepaid_orders, teviq_billing_private.regional_prepaid_capture_receipts,
  teviq_billing_private.regional_prepaid_credits, teviq_billing_private.regional_prepaid_adjustments
  from public, anon, authenticated, service_role;

create function public.post_verified_regional_prepaid_capture(
  p_id uuid, p_brand text, p_order text, p_payment text, p_price_version text, p_currency text, p_total_minor bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_orders%rowtype;
  posted_payment text;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,80}$' then return 'capture_mismatch'; end if;

  select * into issued from teviq_billing_private.regional_prepaid_orders
    where id = p_id and brand_id = p_brand for update;
  if not found or (issued.provider_order_id, issued.price_version, issued.currency, issued.total_minor)
    is distinct from (p_order, p_price_version, p_currency, p_total_minor)
  then return 'capture_mismatch'; end if;

  -- The matching adjustment writer takes this same order lock.
  if exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id = issued.id)
  then return 'adjustment_review_required'; end if;

  select provider_payment_id into posted_payment from teviq_billing_private.regional_prepaid_credits where order_id = issued.id;
  if found then
    if posted_payment = p_payment then return 'already_posted'; end if;
    return 'payment_conflict';
  end if;

  if not exists (select from teviq_billing_private.regional_prepaid_capture_receipts
    where order_id = issued.id and provider_payment_id = p_payment)
  then return 'capture_receipt_required'; end if;

  insert into teviq_billing_private.regional_prepaid_credits (order_id, provider_payment_id)
    values (issued.id, p_payment) on conflict (provider_payment_id) do nothing;
  if not found then return 'payment_conflict'; end if;
  return 'posted';
end;
$$;

create function public.record_verified_regional_prepaid_adjustment(
  p_brand text, p_order text, p_payment text, p_currency text, p_event text, p_kind text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued_id uuid;
  existing teviq_billing_private.regional_prepaid_adjustments%rowtype;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,80}$'
    or p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_kind is null or p_kind not in ('refund', 'dispute')
  then return 'adjustment_mismatch'; end if;

  select id into issued_id from teviq_billing_private.regional_prepaid_orders
    where provider_order_id = p_order and brand_id = p_brand and currency = p_currency for update;
  if not found then return 'adjustment_mismatch'; end if;

  insert into teviq_billing_private.regional_prepaid_adjustments (provider_event_id, order_id, provider_payment_id, event_kind)
    values (p_event, issued_id, p_payment, p_kind) on conflict (provider_event_id) do nothing;
  if found then return 'recorded'; end if;

  select * into existing from teviq_billing_private.regional_prepaid_adjustments where provider_event_id = p_event;
  if (existing.order_id, existing.provider_payment_id, existing.event_kind)
    is not distinct from (issued_id, p_payment, p_kind) then return 'already_recorded'; end if;
  return 'adjustment_conflict';
end;
$$;

revoke all on function public.post_verified_regional_prepaid_capture(uuid, text, text, text, text, text, bigint),
  public.record_verified_regional_prepaid_adjustment(text, text, text, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.post_verified_regional_prepaid_capture(uuid, text, text, text, text, text, bigint),
  public.record_verified_regional_prepaid_adjustment(text, text, text, text, text, text)
  to service_role;
