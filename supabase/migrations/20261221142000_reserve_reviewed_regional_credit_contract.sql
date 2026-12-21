-- A checkout reservation cannot establish its own commercial terms. These
-- versioned rows mirror the approved shared catalog and are checked for parity.
create table teviq_billing_private.regional_credit_contract_terms (
  commercial_version text primary key,
  market text not null,
  currency text not null,
  amount_minor integer not null check (amount_minor > 0),
  monthly_credits integer not null check (monthly_credits > 0),
  channels text[] not null,
  billing_interval text not null check (billing_interval = 'month'),
  interval_count integer not null check (interval_count > 0),
  retired_at timestamptz check (isfinite(retired_at)),
  check ((market, currency) in (('india', 'INR'), ('international', 'USD'))),
  check (channels = array['widget', 'whatsapp', 'instagram'])
);
create unique index regional_credit_contract_current_market_idx
  on teviq_billing_private.regional_credit_contract_terms (market) where retired_at is null;
insert into teviq_billing_private.regional_credit_contract_terms
  (commercial_version, market, currency, amount_minor, monthly_credits, channels, billing_interval, interval_count)
values
  ('credit-subscription-inr-v2', 'india', 'INR', 99900, 1000, array['widget', 'whatsapp', 'instagram'], 'month', 1),
  ('credit-subscription-usd-v1', 'international', 'USD', 1999, 1000, array['widget', 'whatsapp', 'instagram'], 'month', 1);

-- Provision only from reviewed Test Mode read-back evidence for the isolated
-- Razorpay account. There is no attestation writer or seeded plan in this slice.
create table teviq_billing_private.regional_credit_test_plan_attestations (
  provider_plan_id text primary key check (provider_plan_id ~ '^plan_[A-Za-z0-9]+$'),
  commercial_version text not null references teviq_billing_private.regional_credit_contract_terms(commercial_version),
  verified_at timestamptz not null check (isfinite(verified_at)),
  evidence_reference text not null unique check (evidence_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  withdrawn_at timestamptz check (isfinite(withdrawn_at) and withdrawn_at >= verified_at),
  unique (commercial_version, provider_plan_id)
);
create unique index regional_credit_test_plan_current_version_idx
  on teviq_billing_private.regional_credit_test_plan_attestations (commercial_version) where withdrawn_at is null;

-- One provisional snapshot per exact workspace; one request ID globally.
-- Copies retain the original verified owner, business, country policy and terms.
-- This table has no activation, usage, payment, mandate or subscription triggers.
create table teviq_billing_private.regional_credit_contract_reservations (
  brand_id text primary key,
  request_id uuid not null constraint regional_credit_contract_request_key unique,
  workspace_owner_id text not null,
  business_id uuid not null,
  country_code text not null,
  policy_version text not null,
  currency text not null,
  commercial_version text not null,
  provider_plan_id text not null,
  terms jsonb not null check (jsonb_typeof(terms) = 'object'),
  reserved_at timestamptz not null default clock_timestamp(),
  foreign key (brand_id, business_id) references public.billing_verified_business_workspaces (brand_id, business_id),
  foreign key (country_code, policy_version, currency)
    references teviq_billing_private.billing_country_policies (country_code, policy_version, currency),
  foreign key (commercial_version, provider_plan_id)
    references teviq_billing_private.regional_credit_test_plan_attestations (commercial_version, provider_plan_id)
);

alter table teviq_billing_private.regional_credit_contract_terms enable row level security;
alter table teviq_billing_private.regional_credit_test_plan_attestations enable row level security;
alter table teviq_billing_private.regional_credit_contract_reservations enable row level security;
revoke all on teviq_billing_private.regional_credit_contract_terms,
  teviq_billing_private.regional_credit_test_plan_attestations,
  teviq_billing_private.regional_credit_contract_reservations from public, anon, authenticated, service_role;

-- The server submits the owner-scoped catalog snapshot after provider read-back.
-- The request ID is idempotent only for the same current owner, reviewed
-- business/country policy and exact terms. This function does not call the provider.
create function public.reserve_reviewed_regional_credit_contract(
  p_brand text, p_actor text, p_request_id uuid, p_snapshot jsonb
) returns text language plpgsql security definer set search_path = '' as $$
declare
  binding teviq_billing_private.workspace_billing_country_bindings%rowtype;
  terms teviq_billing_private.regional_credit_contract_terms%rowtype;
  plan teviq_billing_private.regional_credit_test_plan_attestations%rowtype;
  existing teviq_billing_private.regional_credit_contract_reservations%rowtype;
  reviewed_market jsonb;
  canonical jsonb;
  failed_constraint text;
begin
  if p_brand is null or length(p_brand) not between 1 and 200 or p_brand = 'teviq'
    or p_actor is null or p_actor !~ '^user_[A-Za-z0-9]{1,195}$' or p_request_id is null
    or jsonb_typeof(p_snapshot) is distinct from 'object'
  then return 'invalid_input'; end if;

  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found then return 'reviewed_market_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id = p_brand and owner_user_id = p_actor for share;
  if not found then return 'reviewed_market_unavailable'; end if;

  select * into binding from teviq_billing_private.workspace_billing_country_bindings
    where brand_id = p_brand and workspace_owner_id = p_actor for share;
  if not found then return 'reviewed_market_unavailable'; end if;
  perform 1 from public.billing_verified_business_workspaces link
    join public.billing_verified_businesses business on business.id = link.business_id
    where link.brand_id = p_brand and link.business_id = binding.business_id for share of link, business;
  if not found then return 'reviewed_market_unavailable'; end if;
  perform 1 from teviq_billing_private.billing_country_policies
    where (country_code, policy_version, currency) = (binding.country_code, binding.policy_version, binding.currency)
      and retired_at is null for share;
  if not found then return 'reviewed_market_unavailable'; end if;

  reviewed_market := public.resolve_reviewed_workspace_billing_market(p_brand, p_actor);
  if reviewed_market is null then return 'reviewed_market_unavailable'; end if;

  -- Existing paid access and all prior financial records require a reviewed
  -- migration. No subscription or reserved/posted legacy value is replaced.
  perform 1 from public.ai_trial_limits where brand_id = p_brand for share;
  if exists (select from public.billing_subscriptions where brand_id = p_brand)
    or exists (select from public.billing_orders where brand_id = p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id = p_brand)
    or exists (select from public.ai_credit_ledger where brand_id = p_brand)
    or exists (select from public.ai_credit_accounts where brand_id = p_brand
      and (available_subpaise > 0 or reserved_subpaise > 0))
    or exists (select from public.ai_trial_limits where brand_id = p_brand
      and (access_mode = 'internal' or (enabled and ends_at > statement_timestamp())))
  then return 'billing_history_requires_review'; end if;

  select * into terms from teviq_billing_private.regional_credit_contract_terms
    where market = reviewed_market->>'market' and currency = binding.currency
      and retired_at is null for share;
  if not found then return 'contract_terms_unavailable'; end if;
  canonical := reviewed_market || jsonb_build_object(
    'commercialVersion', terms.commercial_version, 'amountMinor', terms.amount_minor, 'monthlyCredits', terms.monthly_credits,
    'channels', terms.channels, 'interval', terms.billing_interval, 'intervalCount', terms.interval_count
  );
  if (p_snapshot - 'providerPlanId') is distinct from canonical then return 'contract_terms_mismatch'; end if;

  select * into plan from teviq_billing_private.regional_credit_test_plan_attestations
    where commercial_version = terms.commercial_version and provider_plan_id = p_snapshot->>'providerPlanId'
      and withdrawn_at is null and verified_at <= clock_timestamp() for share;
  if not found then return 'test_plan_unattested'; end if;
  canonical := canonical || jsonb_build_object('providerPlanId', plan.provider_plan_id);
  if p_snapshot is distinct from canonical then return 'contract_terms_mismatch'; end if;

  select * into existing from teviq_billing_private.regional_credit_contract_reservations where brand_id = p_brand;
  if found then
    if (existing.request_id, existing.workspace_owner_id, existing.business_id,
        existing.country_code, existing.policy_version, existing.terms)
      is not distinct from
      (p_request_id, p_actor, binding.business_id, binding.country_code, binding.policy_version, canonical)
    then return 'already_reserved'; end if;
    return 'workspace_contract_conflict';
  end if;

  insert into teviq_billing_private.regional_credit_contract_reservations
    (brand_id, request_id, workspace_owner_id, business_id, country_code, policy_version, currency,
      commercial_version, provider_plan_id, terms)
  values (p_brand, p_request_id, p_actor, binding.business_id, binding.country_code, binding.policy_version,
    binding.currency, terms.commercial_version, plan.provider_plan_id, canonical);
  return 'reserved';
exception when unique_violation then
  get stacked diagnostics failed_constraint = constraint_name;
  if failed_constraint = 'regional_credit_contract_request_key' then return 'request_conflict'; end if;
  raise;
end;
$$;
revoke all on function public.reserve_reviewed_regional_credit_contract(text, text, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.reserve_reviewed_regional_credit_contract(text, text, uuid, jsonb) to service_role;
