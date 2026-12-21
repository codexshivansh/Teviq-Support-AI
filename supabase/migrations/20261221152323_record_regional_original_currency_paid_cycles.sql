-- Isolate regional original-currency evidence from the INR-only legacy ledger.
-- No reviewed mandates are seeded and app roles cannot provision one.
create table teviq_billing_private.regional_paid_mandates (
  provider_subscription_id text primary key check (provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,120}$'),
  brand_id text not null,
  owner_id text not null,
  provider_plan_id text not null,
  commercial_version text not null,
  currency text not null,
  net_minor integer not null check (net_minor > 0),
  tax_minor integer not null check (tax_minor >= 0),
  total_minor integer not null check (total_minor = net_minor::bigint + tax_minor),
  setup_at timestamptz not null check (isfinite(setup_at)),
  authorized_at timestamptz not null check (authorized_at between setup_at and setup_at + interval '6 hours'),
  first_debit_at timestamptz not null check (first_debit_at = setup_at + interval '78 hours'),
  review_reference text not null check (review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  review_required boolean not null default true,
  revoked_at timestamptz check (isfinite(revoked_at)),
  foreign key (brand_id,currency) references teviq_billing_private.regional_credit_contract_reservations(brand_id,currency),
  foreign key (commercial_version,provider_plan_id)
    references teviq_billing_private.regional_credit_test_plan_attestations(commercial_version,provider_plan_id)
);
create unique index regional_paid_mandate_current_workspace_idx
  on teviq_billing_private.regional_paid_mandates(brand_id) where revoked_at is null;

create table teviq_billing_private.regional_paid_cycles (
  payment_id text primary key check (payment_id ~ '^pay_[A-Za-z0-9]{1,120}$'),
  invoice_id text not null unique check (invoice_id ~ '^inv_[A-Za-z0-9]{1,120}$'),
  provider_subscription_id text not null references teviq_billing_private.regional_paid_mandates(provider_subscription_id),
  currency text not null check (currency in ('INR','USD')),
  total_minor integer not null check (total_minor > 0),
  included_tokens bigint not null check (included_tokens > 0),
  period_start timestamptz not null check (isfinite(period_start)),
  period_end timestamptz not null check (isfinite(period_end) and period_end > period_start),
  provider_paid_at timestamptz not null check (provider_paid_at >= period_start and provider_paid_at < period_end),
  receipt_reference text not null unique check (receipt_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  unique (provider_subscription_id,period_start)
);
alter table teviq_billing_private.regional_paid_mandates enable row level security;
alter table teviq_billing_private.regional_paid_cycles enable row level security;
revoke all on teviq_billing_private.regional_paid_mandates, teviq_billing_private.regional_paid_cycles
  from public,anon,authenticated,service_role;

-- The caller independently verifies the signed receipt and the exact
-- provider invoice/payment. This function binds those facts to a reviewed
-- mandate under the workspace lock without allocating spendable funding.
create function public.record_verified_regional_paid_cycle(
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
revoke all on function public.record_verified_regional_paid_cycle(text,text,text,text,text,integer,timestamptz,timestamptz,timestamptz,text)
  from public,anon,authenticated,service_role;
grant execute on function public.record_verified_regional_paid_cycle(text,text,text,text,text,integer,timestamptz,timestamptz,timestamptz,text)
  to service_role;

-- Checkout is a read of an existing, exact order. It cannot create an order
-- or debit the payer. Lock subscription before workspace, as paid admission
-- already does, and evaluate the expiry against wall-clock time.
create or replace function public.read_eligible_regional_prepaid_checkout(
  p_brand text, p_actor text, p_quote uuid, p_test_key_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  access_limit public.ai_trial_limits%rowtype;
  regional_mandate teviq_billing_private.regional_paid_mandates%rowtype;
  regional_end timestamptz;
  legacy_subscription_found boolean;
  cycle public.ai_usage_cycles%rowtype;
  issued teviq_billing_private.regional_prepaid_quotes%rowtype;
  accepted teviq_billing_private.regional_prepaid_quote_acceptances%rowtype;
  bound teviq_billing_private.regional_prepaid_orders%rowtype;
  current_quote jsonb;
  plan_expires_at timestamptz;
  observed_at timestamptz;
  grace_ends_at timestamptz;
  in_grace boolean;
begin
  select * into subscription from public.billing_subscriptions where brand_id=p_brand for update;
  legacy_subscription_found := found;

  select * into issued from teviq_billing_private.regional_prepaid_quotes
    where id=p_quote and brand_id=p_brand and owner_id=p_actor;
  if not found then return null; end if;
  current_quote := public.issue_reviewed_regional_prepaid_quote(p_brand,p_actor,p_quote,issued.package_version);
  if current_quote->>'status' is distinct from 'quoted' then return null; end if;

  select * into accepted from teviq_billing_private.regional_prepaid_quote_acceptances
    where quote_id=p_quote and owner_id=p_actor;
  if not found or accepted.accepted_terms is distinct from current_quote->'quote' then return null; end if;

  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=p_actor;
  if not found then return null; end if;
  if legacy_subscription_found and (
      (subscription.owner_user_id,subscription.currency,subscription.plan_version,subscription.provider_plan_id,
       subscription.amount_paise) is distinct from (p_actor,contract.currency,contract.commercial_version,contract.provider_plan_id,
       (contract.terms->>'amountMinor')::integer)
      or subscription.provider_subscription_id is null or subscription.paid_until is null
      or subscription.access_started_at is null
      or subscription.review_required or subscription.renewal_charge_review_required or subscription.subscription_refund_review_required
  ) then return null; end if;
  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version
      and withdrawn_at is null and verified_at <= clock_timestamp() for share;
  if not found or plan_expires_at is null then return null; end if;

  perform 1 from teviq_billing_private.regional_prepaid_provider_order_claims
    where quote_id=p_quote and brand_id=p_brand and provider_test_key_id=p_test_key_id;
  if not found then return null; end if;
  select * into bound from teviq_billing_private.regional_prepaid_orders where id=p_quote and brand_id=p_brand for share;
  if not found or (bound.currency,bound.price_version,bound.total_minor,bound.credit_tokens,bound.net_minor,bound.tax_minor,
      bound.quote_evidence_reference) is distinct from (issued.currency,issued.terms->>'priceVersion',
      (issued.terms->>'totalMinor')::bigint,(issued.terms->>'creditTokens')::bigint,(issued.terms->>'netMinor')::bigint,
      (issued.terms->>'taxMinor')::bigint,issued.review_reference)
    or exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id=bound.id)
    or exists (select from teviq_billing_private.regional_prepaid_capture_receipts where order_id=bound.id)
    or exists (select from teviq_billing_private.regional_prepaid_credits where order_id=bound.id)
  then return null; end if;

  if not legacy_subscription_found then
    perform 1 from public.ai_trial_limits where brand_id=p_brand and (not enabled or access_mode='internal') for share;
    if found then return null; end if;
    select * into regional_mandate from teviq_billing_private.regional_paid_mandates
      where brand_id=p_brand and owner_id=p_actor and revoked_at is null and not review_required
        and (currency,commercial_version,provider_plan_id,net_minor) =
          (contract.currency,contract.commercial_version,contract.provider_plan_id,(contract.terms->>'amountMinor')::integer) for share;
    if not found then return null; end if;
    observed_at := clock_timestamp();
    select period_end into regional_end from teviq_billing_private.regional_paid_cycles
      where provider_subscription_id=regional_mandate.provider_subscription_id and currency=regional_mandate.currency
        and total_minor=regional_mandate.total_minor and period_start<=observed_at and period_end>observed_at
        and provider_paid_at<=observed_at;
    if not found or least(issued.expires_at,plan_expires_at,regional_end)<=observed_at then return null; end if;

    return jsonb_build_object(
      'providerOrderId',bound.provider_order_id,'quoteId',bound.id,'currency',bound.currency,
      'priceVersion',bound.price_version,'totalMinor',bound.total_minor,
      'accessMode','paid','checkoutBefore',least(issued.expires_at,plan_expires_at,regional_end)
    );
  end if;

  select * into access_limit from public.ai_trial_limits where brand_id=p_brand for share;
  if not found or not access_limit.enabled or access_limit.access_mode <> 'paid'
    or access_limit.starts_at is null or access_limit.ends_at is distinct from subscription.paid_until
  then return null; end if;
  select * into cycle from public.ai_usage_cycles where subscription_id=subscription.id and brand_id=p_brand
    and cycle_kind='paid' and period_end=subscription.paid_until for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if least(issued.expires_at,plan_expires_at) <= observed_at or access_limit.starts_at > observed_at
    or cycle.period_start > observed_at or not exists (
      select from public.billing_subscription_payments payment where payment.payment_id=cycle.source_payment_id
        and payment.subscription_id=subscription.id and payment.provider_subscription_id=subscription.provider_subscription_id
        and payment.amount_paise=subscription.amount_paise and payment.period_start=cycle.period_start and payment.period_end=cycle.period_end
        and payment.provider_paid_at > 'epoch'::timestamptz and payment.provider_paid_at <= observed_at
    )
  then return null; end if;

  in_grace := observed_at >= subscription.paid_until;
  if in_grace then
    grace_ends_at := subscription.paid_until + interval '48 hours';
    if observed_at >= grace_ends_at or not exists (
      select from public.billing_verified_grace_evidence(p_brand,null) evidence
        where evidence.anchor=subscription.paid_until and evidence.replacement_id is null
          and evidence.first_verified_failure >= subscription.paid_until and evidence.first_verified_failure <= observed_at
    ) then return null; end if;
  end if;

  return jsonb_build_object(
    'providerOrderId',bound.provider_order_id,'quoteId',bound.id,'currency',bound.currency,
    'priceVersion',bound.price_version,'totalMinor',bound.total_minor,
    'accessMode',case when in_grace then 'grace' else 'paid' end,
    'checkoutBefore',least(issued.expires_at,plan_expires_at,coalesce(grace_ends_at,subscription.paid_until))
  );
end;
$$;
