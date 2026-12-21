-- Apply the lock, reference backfill and access controls as one PostgreSQL
-- statement when the migration runner sends statements individually.
do $country_correction_migration$
begin
-- Keep every country review reference reserved after the binding advances.
-- The base binder still receives its existing review_conflict outcome on reuse.
lock table teviq_billing_private.workspace_billing_country_bindings in share row exclusive mode;
create table teviq_billing_private.billing_country_review_references (
  review_reference text primary key
);
insert into teviq_billing_private.billing_country_review_references (review_reference)
select review_reference from teviq_billing_private.workspace_billing_country_bindings;

create function teviq_billing_private.retain_billing_country_review_reference()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.review_reference = old.review_reference then return new; end if;
  insert into teviq_billing_private.billing_country_review_references (review_reference)
  values (new.review_reference) on conflict do nothing;
  if not found then
    raise unique_violation using constraint = 'workspace_billing_country_review_key';
  end if;
  return new;
end;
$$;
create trigger retain_billing_country_review_reference
before insert or update of review_reference on teviq_billing_private.workspace_billing_country_bindings
for each row execute function teviq_billing_private.retain_billing_country_review_reference();

create table teviq_billing_private.billing_country_corrections (
  review_reference text primary key
    references teviq_billing_private.billing_country_review_references (review_reference),
  brand_id text not null,
  prior_binding jsonb not null,
  corrected_binding jsonb not null,
  policy_approval_reference text not null,
  corrected_at timestamptz not null
);

alter table teviq_billing_private.billing_country_review_references enable row level security;
alter table teviq_billing_private.billing_country_corrections enable row level security;
revoke all on teviq_billing_private.billing_country_review_references,
  teviq_billing_private.billing_country_corrections from public, anon, authenticated, service_role;
revoke all on function teviq_billing_private.retain_billing_country_review_reference()
  from public, anon, authenticated, service_role;

-- Privileged offline review only. The caller attests that the initial recorded
-- country was incorrect. Relocation and existing financial history require a
-- separately reviewed migration. No country is selected from client or IP data.
create function teviq_billing_private.correct_reviewed_workspace_billing_country(
  p_brand text, p_business uuid, p_owner text, p_operator text,
  p_prior_review text, p_prior_country text, p_prior_policy text,
  p_country text, p_policy text, p_correction_review text
) returns text language plpgsql set search_path = '' set timezone = 'UTC' as $$
declare
  binding teviq_billing_private.workspace_billing_country_bindings%rowtype;
  corrected teviq_billing_private.workspace_billing_country_bindings%rowtype;
  audit teviq_billing_private.billing_country_corrections%rowtype;
  approved teviq_billing_private.billing_country_policies%rowtype;
  corrected_time timestamptz;
  failed_constraint text;
begin
  if p_brand is null or length(p_brand) not between 1 and 200 or p_brand = 'teviq' or p_business is null
    or p_owner is null or p_owner !~ '^user_[A-Za-z0-9]{1,195}$'
    or p_operator is null or p_operator !~ '^user_[A-Za-z0-9]{1,195}$'
    or p_prior_country is null or p_prior_country !~ '^[A-Z]{2}$'
    or p_country is null or p_country !~ '^[A-Z]{2}$' or p_country = p_prior_country
    or p_prior_policy is null or p_prior_policy !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    or p_policy is null or p_policy !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    or p_prior_review is null or p_prior_review !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
    or p_correction_review is null or p_correction_review !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
    or p_prior_review = p_correction_review
  then return 'invalid_input'; end if;

  perform 1 from public.platform_team_members
    where user_id = p_operator and role = 'platform_owner' and status = 'active'
      and verified_at <= clock_timestamp() for share;
  if not found then return 'operator_unavailable'; end if;

  -- Take the same workspace lock used by binding, ownership changes and
  -- regional reservations. Lock the verified owner claim before inspecting it.
  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found then return 'workspace_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id = p_brand and owner_user_id = p_owner for share;
  if not found then return 'workspace_unavailable'; end if;

  select * into binding from teviq_billing_private.workspace_billing_country_bindings
    where brand_id = p_brand and business_id = p_business and workspace_owner_id = p_owner for update;
  if not found then return 'binding_unavailable'; end if;

  perform 1 from public.billing_verified_business_workspaces link
    join public.billing_verified_businesses business on business.id = link.business_id
    where link.brand_id = p_brand and link.business_id = p_business
      and link.bound_at <= binding.bound_at and business.verified_at <= binding.bound_at
    for share of link, business;
  if not found then return 'verified_business_required'; end if;

  -- Regional quotes, mandates and payments depend on the immutable reservation.
  if exists (select from teviq_billing_private.regional_credit_contract_reservations where brand_id = p_brand)
    or exists (select from public.billing_subscriptions where brand_id = p_brand)
    or exists (select from public.billing_orders where brand_id = p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id = p_brand)
    or exists (select from public.ai_credit_ledger where brand_id = p_brand)
    or exists (select from public.ai_usage_cycles where brand_id = p_brand)
    or exists (select from public.ai_usage_events where brand_id = p_brand)
    or exists (select from public.ai_trial_limits where brand_id = p_brand)
    or exists (select from public.ai_postpaid_consents where brand_id = p_brand)
    or exists (select from public.ai_credit_accounts where brand_id = p_brand
      and (available_subpaise > 0 or reserved_subpaise > 0))
  then return 'billing_history_requires_review'; end if;

  select * into audit from teviq_billing_private.billing_country_corrections
    where review_reference = p_correction_review;
  if found then
    if audit.brand_id = p_brand and audit.corrected_binding = to_jsonb(binding)
      and binding.operator_user_id = p_operator and binding.country_code = p_country and binding.policy_version = p_policy
      and (audit.prior_binding->>'review_reference', audit.prior_binding->>'country_code', audit.prior_binding->>'policy_version')
        = (p_prior_review, p_prior_country, p_prior_policy)
    then return 'already_corrected'; end if;
    return 'review_conflict';
  end if;

  if (binding.review_reference, binding.country_code, binding.policy_version)
    is distinct from (p_prior_review, p_prior_country, p_prior_policy) then return 'binding_changed'; end if;

  select * into approved from teviq_billing_private.billing_country_policies
    where country_code = p_country and policy_version = p_policy and retired_at is null for share;
  corrected_time := clock_timestamp();
  if not found or approved.effective_at > corrected_time then return 'country_not_eligible'; end if;

  update teviq_billing_private.workspace_billing_country_bindings
    set country_code = approved.country_code, policy_version = approved.policy_version, currency = approved.currency,
      review_reference = p_correction_review, operator_user_id = p_operator, bound_at = corrected_time
    where brand_id = p_brand returning * into strict corrected;

  insert into teviq_billing_private.billing_country_corrections
    (review_reference, brand_id, prior_binding, corrected_binding, policy_approval_reference, corrected_at)
  values (p_correction_review, p_brand, to_jsonb(binding), to_jsonb(corrected), approved.approval_reference, corrected_time);
  return 'corrected';
exception when unique_violation then
  get stacked diagnostics failed_constraint = constraint_name;
  if failed_constraint = 'workspace_billing_country_review_key' then return 'review_conflict'; end if;
  raise;
end;
$$;
revoke all on function teviq_billing_private.correct_reviewed_workspace_billing_country(
  text, uuid, text, text, text, text, text, text, text, text
) from public, anon, authenticated, service_role;
end;
$country_correction_migration$;
