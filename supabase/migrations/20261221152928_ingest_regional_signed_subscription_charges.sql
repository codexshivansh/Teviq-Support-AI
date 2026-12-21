create table teviq_billing_private.regional_subscription_charge_receipts (
  body_digest text primary key check (body_digest ~ '^[a-f0-9]{64}$'),
  provider_event_id text not null unique check (provider_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  provider_subscription_id text not null references teviq_billing_private.regional_paid_mandates(provider_subscription_id),
  payment_id text not null unique check (payment_id ~ '^pay_[A-Za-z0-9]{1,120}$'),
  invoice_id text not null unique check (invoice_id ~ '^inv_[A-Za-z0-9]{1,120}$'),
  currency text not null check (currency in ('INR','USD')),
  total_minor integer not null check (total_minor > 0),
  received_at timestamptz not null default clock_timestamp()
);
alter table teviq_billing_private.regional_subscription_charge_receipts enable row level security;
revoke all on teviq_billing_private.regional_subscription_charge_receipts from public,anon,authenticated,service_role;

-- The ingress checks the configured Test Mode account and authenticates the
-- raw body. The scoped mandate provides the canonical commercial terms.
create function public.record_regional_subscription_charge_receipt(
  p_brand text,p_subscription text,p_plan text,p_payment text,p_invoice text,p_currency text,p_total_minor integer,
  p_event text,p_digest text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  existing teviq_billing_private.regional_subscription_charge_receipts%rowtype;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,120}$'
    or p_invoice is null or p_invoice !~ '^inv_[A-Za-z0-9]{1,120}$'
    or p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
  then return jsonb_build_object('status','receipt_mismatch'); end if;
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand for share;
  if not found then return jsonb_build_object('status','unmatched'); end if;
  if (mandate.provider_plan_id,mandate.currency,mandate.total_minor) is distinct from (p_plan,p_currency,p_total_minor)
  then return jsonb_build_object('status','receipt_mismatch'); end if;

  insert into teviq_billing_private.regional_subscription_charge_receipts
    (body_digest,provider_event_id,provider_subscription_id,payment_id,invoice_id,currency,total_minor)
  values (p_digest,p_event,p_subscription,p_payment,p_invoice,p_currency,p_total_minor)
  on conflict do nothing;
  if not found then
    select * into existing from teviq_billing_private.regional_subscription_charge_receipts where body_digest=p_digest;
    if not found or (existing.provider_subscription_id,existing.payment_id,existing.invoice_id,existing.currency,existing.total_minor)
      is distinct from (p_subscription,p_payment,p_invoice,p_currency,p_total_minor)
    then return jsonb_build_object('status','receipt_conflict'); end if;
  end if;

  if exists (select from teviq_billing_private.regional_paid_cycles cycle
      where cycle.payment_id=p_payment and cycle.provider_subscription_id=p_subscription
        and cycle.receipt_reference='sha256:'||p_digest)
  then return jsonb_build_object('status','complete'); end if;
  return jsonb_build_object('status','ready','mandate',jsonb_build_object(
    'providerSubscriptionId',mandate.provider_subscription_id,'providerPlanId',mandate.provider_plan_id,
    'currency',mandate.currency,'totalMinor',mandate.total_minor,'firstDebitAt',mandate.first_debit_at
  ));
end;
$$;
revoke all on function public.record_regional_subscription_charge_receipt(text,text,text,text,text,text,integer,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.record_regional_subscription_charge_receipt(text,text,text,text,text,text,integer,text,text)
  to service_role;

create or replace function public.record_verified_regional_paid_cycle(
  p_brand text, p_subscription text, p_payment text, p_invoice text, p_currency text, p_total_minor integer,
  p_start timestamptz, p_end timestamptz, p_paid_at timestamptz, p_receipt text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  stored teviq_billing_private.regional_paid_cycles%rowtype;
  expected_start timestamptz;
  plan_expires_at timestamptz;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,120}$'
    or p_invoice is null or p_invoice !~ '^inv_[A-Za-z0-9]{1,120}$'
    or p_receipt is null or p_receipt !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
    or p_start is null or p_end is null or p_paid_at is null
    or not isfinite(p_start) or not isfinite(p_end) or not isfinite(p_paid_at)
    or p_start >= p_end or p_paid_at < p_start or p_paid_at >= p_end or p_paid_at > clock_timestamp()
  then return 'invoice_mismatch'; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'mandate_unavailable'; end if;
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand for update;
  if not found then return 'mandate_unavailable'; end if;
  if (mandate.currency,mandate.total_minor) is distinct from (p_currency,p_total_minor) then return 'invoice_mismatch'; end if;

  if not exists (
    select from teviq_billing_private.regional_subscription_charge_receipts receipt
      where p_receipt ~ '^sha256:[a-f0-9]{64}$' and receipt.body_digest=substring(p_receipt from 8) and receipt.provider_subscription_id=p_subscription
        and receipt.payment_id=p_payment and receipt.invoice_id=p_invoice
        and (receipt.currency,receipt.total_minor)=(p_currency,p_total_minor)
  ) then return 'signed_receipt_required'; end if;

  select * into stored from teviq_billing_private.regional_paid_cycles where payment_id=p_payment;
  if found then
    if (stored.provider_subscription_id,stored.invoice_id,stored.currency,stored.total_minor,stored.period_start,
        stored.period_end,stored.provider_paid_at,stored.receipt_reference)
      is not distinct from (p_subscription,p_invoice,p_currency,p_total_minor,p_start,p_end,p_paid_at,p_receipt)
    then return 'already_recorded'; end if;
    return 'invoice_conflict';
  end if;

  select * into contract from teviq_billing_private.regional_credit_contract_reservations where brand_id=p_brand for share;
  if not found or (contract.workspace_owner_id,contract.currency,contract.commercial_version,contract.provider_plan_id,
      (contract.terms->>'amountMinor')::integer)
    is distinct from (mandate.owner_id,mandate.currency,mandate.commercial_version,mandate.provider_plan_id,mandate.net_minor)
    or mandate.review_required or mandate.revoked_at is not null or exists (
      select from public.billing_subscriptions where brand_id=p_brand or provider_subscription_id=p_subscription
    )
  then return 'mandate_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=mandate.owner_id for share;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,mandate.owner_id) is null
  then return 'mandate_unavailable'; end if;
  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  if not found or plan_expires_at is null or plan_expires_at<=clock_timestamp() then return 'mandate_unavailable'; end if;

  select coalesce(max(period_end),mandate.first_debit_at) into expected_start
    from teviq_billing_private.regional_paid_cycles where provider_subscription_id=p_subscription;
  if p_start is distinct from expected_start then return 'cycle_boundary_mismatch'; end if;
  if exists (select from public.billing_subscription_payments where payment_id=p_payment or invoice_id=p_invoice)
  then return 'invoice_conflict'; end if;

  insert into teviq_billing_private.regional_paid_cycles
    (payment_id,invoice_id,provider_subscription_id,currency,total_minor,included_tokens,period_start,period_end,provider_paid_at,receipt_reference)
  values (p_payment,p_invoice,p_subscription,p_currency,p_total_minor,(contract.terms->>'monthlyCredits')::bigint*1000,
    p_start,p_end,p_paid_at,p_receipt) on conflict do nothing;
  if not found then return 'invoice_conflict'; end if;
  if plan_expires_at<=clock_timestamp() then raise exception 'regional_paid_cycle_review_expired'; end if;
  return 'recorded';
end;
$$;
