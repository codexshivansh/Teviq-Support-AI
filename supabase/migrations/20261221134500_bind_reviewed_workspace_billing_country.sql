-- Billing country is reviewed separately from contact details and trial eligibility.
-- No checkout reads this binding. International policy rows require a separate approval.
create table teviq_billing_private.billing_country_policies (
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  policy_version text not null check (policy_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
  currency text not null check (
    (country_code = 'IN' and currency = 'INR') or (country_code <> 'IN' and currency = 'USD')
  ),
  approval_reference text not null check (approval_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  effective_at timestamptz not null check (isfinite(effective_at)),
  retired_at timestamptz check (isfinite(retired_at) and retired_at >= effective_at),
  primary key (country_code, policy_version, currency)
);
create unique index billing_country_one_current_policy
  on teviq_billing_private.billing_country_policies (country_code) where retired_at is null;

insert into teviq_billing_private.billing_country_policies
  (country_code, policy_version, currency, approval_reference, effective_at)
values ('IN', 'india-billing-country-v1', 'INR', 'master-commercial-spec-20261221', statement_timestamp());

alter table public.billing_verified_business_workspaces
  add constraint billing_verified_business_workspace_identity unique (brand_id, business_id);

create table teviq_billing_private.workspace_billing_country_bindings (
  brand_id text primary key,
  business_id uuid not null,
  country_code text not null,
  policy_version text not null,
  currency text not null,
  workspace_owner_id text not null,
  operator_user_id text not null,
  review_reference text not null constraint workspace_billing_country_review_key unique,
  bound_at timestamptz not null,
  foreign key (brand_id, business_id)
    references public.billing_verified_business_workspaces (brand_id, business_id),
  foreign key (country_code, policy_version, currency)
    references teviq_billing_private.billing_country_policies (country_code, policy_version, currency)
);

alter table teviq_billing_private.billing_country_policies enable row level security;
alter table teviq_billing_private.workspace_billing_country_bindings enable row level security;
revoke all on teviq_billing_private.billing_country_policies, teviq_billing_private.workspace_billing_country_bindings
  from public, anon, authenticated, service_role;

create function teviq_billing_private.bind_reviewed_workspace_billing_country(
  p_brand text, p_business uuid, p_workspace_owner text, p_operator text,
  p_country text, p_policy text, p_review text
) returns text language plpgsql set search_path = '' as $$
declare
  existing teviq_billing_private.workspace_billing_country_bindings%rowtype;
  policy teviq_billing_private.billing_country_policies%rowtype;
  bound_at timestamptz;
  failed_constraint text;
begin
  if p_brand is null or length(p_brand) not between 1 and 200 or p_brand = 'teviq'
    or p_business is null
    or p_workspace_owner is null or p_workspace_owner !~ '^user_[A-Za-z0-9]{1,195}$'
    or p_operator is null or p_operator !~ '^user_[A-Za-z0-9]{1,195}$'
    or p_country is null or p_country !~ '^[A-Z]{2}$'
    or p_policy is null or p_policy !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    or p_review is null or p_review !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
  then return 'invalid_input'; end if;

  perform 1 from public.platform_team_members
    where user_id = p_operator and role = 'platform_owner' and status = 'active'
      and verified_at <= clock_timestamp() for share;
  if not found then return 'operator_unavailable'; end if;

  -- Serialize with verified business binding, subscription creation and workspace transfer.
  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found or public.workspace_team_role(p_workspace_owner, p_brand) is distinct from 'owner' then
    return 'workspace_unavailable';
  end if;

  perform 1 from public.billing_verified_business_workspaces link
    join public.billing_verified_businesses business on business.id = link.business_id
    where link.brand_id = p_brand and link.business_id = p_business
      and business.verified_at <= clock_timestamp() for share of link, business;
  if not found then return 'verified_business_required'; end if;

  select * into existing from teviq_billing_private.workspace_billing_country_bindings where brand_id = p_brand;
  if found then
    if (existing.business_id, existing.country_code, existing.policy_version, existing.workspace_owner_id,
        existing.operator_user_id, existing.review_reference)
      is not distinct from (p_business, p_country, p_policy, p_workspace_owner, p_operator, p_review) then
      return 'already_bound';
    end if;
    return 'country_migration_requires_review';
  end if;

  if exists (select from public.billing_subscriptions where brand_id = p_brand)
    or exists (select from public.billing_orders where brand_id = p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id = p_brand)
    or exists (select from public.ai_credit_ledger where brand_id = p_brand)
    or exists (select from public.ai_credit_accounts where brand_id = p_brand
      and (available_subpaise > 0 or reserved_subpaise > 0)) then
    return 'billing_history_requires_review';
  end if;

  select * into policy from teviq_billing_private.billing_country_policies
    where country_code = p_country and policy_version = p_policy and retired_at is null for share;
  bound_at := clock_timestamp();
  if not found or policy.effective_at > bound_at then return 'country_not_eligible'; end if;

  insert into teviq_billing_private.workspace_billing_country_bindings
    (brand_id, business_id, country_code, policy_version, currency, workspace_owner_id,
      operator_user_id, review_reference, bound_at)
  values (p_brand, p_business, p_country, p_policy, policy.currency, p_workspace_owner, p_operator, p_review, bound_at);
  return 'bound';
exception when unique_violation then
  get stacked diagnostics failed_constraint = constraint_name;
  if failed_constraint = 'workspace_billing_country_review_key' then return 'review_conflict'; end if;
  raise;
end;
$$;
revoke all on function teviq_billing_private.bind_reviewed_workspace_billing_country(text, uuid, text, text, text, text, text)
  from public, anon, authenticated, service_role;
