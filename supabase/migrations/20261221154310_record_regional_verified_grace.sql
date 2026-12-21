-- Grace evidence follows the latest actually paid regional cycle. It never
-- creates a paid cycle, allocates included credits, or authorizes postpaid use.
create table teviq_billing_private.regional_renewal_observations (
  receipt_digest text primary key check (receipt_digest ~ '^[a-f0-9]{64}$'),
  paid_payment_id text not null references teviq_billing_private.regional_paid_cycles(payment_id),
  failed_invoice_id text check (failed_invoice_id ~ '^inv_[A-Za-z0-9]{1,120}$'),
  provider_status text not null check (provider_status in ('pending','halted','active','cancelled','paused','completed','expired')),
  provider_observed_at timestamptz not null check (isfinite(provider_observed_at)),
  recorded_at timestamptz not null default clock_timestamp(),
  check ((provider_status in ('pending','halted')) = (failed_invoice_id is not null))
);
create index regional_renewal_observations_latest_idx
  on teviq_billing_private.regional_renewal_observations(paid_payment_id,provider_observed_at desc);
alter table teviq_billing_private.regional_renewal_observations enable row level security;
revoke all on teviq_billing_private.regional_renewal_observations from public,anon,authenticated,service_role;

-- Call only after authenticating the exact provider event and independently
-- reading the mandate and, for a failure, the exact unpaid renewal invoice.
create function public.record_verified_regional_renewal_observation(
  p_brand text,p_subscription text,p_status text,p_at timestamptz,p_digest text,
  p_invoice text,p_currency text,p_total_minor integer,p_cycle_start timestamptz
) returns text language plpgsql security definer set search_path='' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  prior teviq_billing_private.regional_renewal_observations%rowtype;
begin
  if p_status is null or p_status not in ('pending','halted','active','cancelled','paused','completed','expired')
    or p_at is null or not isfinite(p_at) or p_at>clock_timestamp()
    or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
  then return 'renewal_evidence_mismatch'; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'mandate_unavailable'; end if;
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand and revoked_at is null and not review_required for update;
  if not found then return 'mandate_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=mandate.owner_id for share;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,mandate.owner_id) is null
  then return 'mandate_unavailable'; end if;

  select * into cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=p_subscription and currency=mandate.currency and total_minor=mandate.total_minor
    order by period_end desc limit 1;
  if not found or p_at<cycle.period_end then return 'renewal_evidence_mismatch'; end if;
  if p_status in ('pending','halted') then
    if p_invoice is null or p_invoice !~ '^inv_[A-Za-z0-9]{1,120}$' or
      (p_currency,p_total_minor,p_cycle_start) is distinct from (cycle.currency,cycle.total_minor,cycle.period_end)
      or exists (select from teviq_billing_private.regional_paid_cycles where invoice_id=p_invoice)
      or exists (select from public.billing_subscription_payments where invoice_id=p_invoice)
    then return 'renewal_evidence_mismatch'; end if;
  elsif p_invoice is not null or p_currency is not null or p_total_minor is not null or p_cycle_start is not null
  then return 'renewal_evidence_mismatch'; end if;

  insert into teviq_billing_private.regional_renewal_observations
    (receipt_digest,paid_payment_id,failed_invoice_id,provider_status,provider_observed_at)
  values (p_digest,cycle.payment_id,p_invoice,p_status,p_at) on conflict (receipt_digest) do nothing;
  if found then return 'recorded'; end if;
  select * into prior from teviq_billing_private.regional_renewal_observations where receipt_digest=p_digest;
  if (prior.paid_payment_id,prior.failed_invoice_id,prior.provider_status,prior.provider_observed_at)
    is not distinct from (cycle.payment_id,p_invoice,p_status,p_at) then return 'already_recorded'; end if;
  return 'observation_conflict';
end;
$$;

revoke all on function public.record_verified_regional_renewal_observation(text,text,text,timestamptz,text,text,text,integer,timestamptz)
  from public,anon,authenticated,service_role;
grant execute on function public.record_verified_regional_renewal_observation(text,text,text,timestamptz,text,text,text,integer,timestamptz)
  to service_role;

create or replace function public.read_eligible_regional_prepaid_checkout(
  p_brand text, p_actor text, p_quote uuid, p_test_key_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  access_limit public.ai_trial_limits%rowtype;
  regional_mandate teviq_billing_private.regional_paid_mandates%rowtype;
  regional_cycle teviq_billing_private.regional_paid_cycles%rowtype;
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
    select * into regional_cycle from teviq_billing_private.regional_paid_cycles
      where provider_subscription_id=regional_mandate.provider_subscription_id and currency=regional_mandate.currency
        and total_minor=regional_mandate.total_minor and period_start<=observed_at and provider_paid_at<=observed_at
      order by period_end desc limit 1;
    if not found then return null; end if;
    in_grace := regional_cycle.period_end<=observed_at;
    regional_end := regional_cycle.period_end;
    if in_grace then
      regional_end := regional_cycle.period_end+interval '48 hours';
      -- Equal-time contradictory observations do not open grace.
      if regional_end<=observed_at or not exists (
        select from teviq_billing_private.regional_renewal_observations failure
        where failure.paid_payment_id=regional_cycle.payment_id and failure.provider_status in ('pending','halted')
          and failure.provider_observed_at between regional_cycle.period_end and observed_at
          and not exists (
            select from teviq_billing_private.regional_renewal_observations newer
            where newer.paid_payment_id=failure.paid_payment_id and newer.provider_observed_at<=observed_at
              and (newer.provider_observed_at>failure.provider_observed_at or
                (newer.provider_observed_at=failure.provider_observed_at and
                  (newer.provider_status not in ('pending','halted') or newer.failed_invoice_id is distinct from failure.failed_invoice_id)))
          )
      ) then return null; end if;
    end if;
    if least(issued.expires_at,plan_expires_at,regional_end)<=observed_at then return null; end if;

    return jsonb_build_object(
      'providerOrderId',bound.provider_order_id,'quoteId',bound.id,'currency',bound.currency,
      'priceVersion',bound.price_version,'totalMinor',bound.total_minor,
      'accessMode',case when in_grace then 'grace' else 'paid' end,
      'checkoutBefore',least(issued.expires_at,plan_expires_at,regional_end)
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
