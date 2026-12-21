-- Check all historical order currencies, including closed and cancelled orders.
create index billing_orders_workspace_currency_idx on public.billing_orders (brand_id, currency);

-- Pricing metadata only. A future checkout must independently bind this policy
-- to the immutable contract under its write locks and verify payment eligibility.
create function public.resolve_reviewed_workspace_billing_market(p_brand text, p_actor text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'market', case when binding.country_code = 'IN' then 'india' else 'international' end,
    'currency', binding.currency,
    'policyVersion', binding.policy_version
  )
  from teviq_billing_private.workspace_billing_country_bindings binding
  join public.billing_verified_business_workspaces link
    on link.brand_id = binding.brand_id and link.business_id = binding.business_id
  join public.billing_verified_businesses business on business.id = link.business_id
  join teviq_billing_private.billing_country_policies policy
    on (policy.country_code, policy.policy_version, policy.currency)
     = (binding.country_code, binding.policy_version, binding.currency)
  where binding.brand_id = p_brand and p_brand <> 'teviq'
    and binding.workspace_owner_id = p_actor
    and public.workspace_team_role(p_actor, p_brand) = 'owner'
    and binding.bound_at <= statement_timestamp()
    and link.bound_at <= binding.bound_at
    and business.verified_at <= binding.bound_at
    and policy.effective_at <= binding.bound_at and policy.retired_at is null
    and not exists (
      select from public.billing_subscriptions
      where brand_id = p_brand and currency is distinct from binding.currency
    )
    and not exists (
      select from public.billing_orders
      where brand_id = p_brand and currency is distinct from binding.currency
    )
    and not exists (
      select from public.ai_wallet_recharges
      where brand_id = p_brand and currency is distinct from binding.currency
    )
    and (binding.currency = 'INR' or (
      -- Legacy subpaise are INR. A zero net sum still has original ledger history.
      not exists (select from public.ai_credit_ledger where brand_id = p_brand)
      and not exists (
        select from public.ai_credit_accounts
        where brand_id = p_brand and (available_subpaise > 0 or reserved_subpaise > 0)
      )
    ));
$$;
revoke all on function public.resolve_reviewed_workspace_billing_market(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.resolve_reviewed_workspace_billing_market(text, text) to service_role;
