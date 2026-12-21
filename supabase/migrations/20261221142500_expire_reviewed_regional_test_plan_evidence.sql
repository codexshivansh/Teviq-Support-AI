-- The reviewed evidence must cover merchant capability for this exact Test Mode
-- plan and include an explicit validity deadline. Existing attestations without
-- a reviewed deadline fail closed. Provisioning remains outside the app role.
alter table teviq_billing_private.regional_credit_test_plan_attestations
  add column expires_at timestamptz
    check (isfinite(expires_at) and expires_at > verified_at);

create or replace function public.reserve_reviewed_regional_credit_contract(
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
  -- Evaluate the deadline after taking the row lock, including on exact replays.
  if not found or plan.expires_at is null or plan.expires_at <= clock_timestamp()
  then return 'test_plan_unattested'; end if;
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
