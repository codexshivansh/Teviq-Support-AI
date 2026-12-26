-- Give verified active Point 7 cycles room for paid, carried and prepaid credits.
-- Replaces only the private safety lookup. No stored terms or limits change.
create or replace function teviq_billing_private.resolve_regional_paid_daily_safety(
  p_brand text,p_currency text,p_contract uuid,p_paid_payment text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  safety public.ai_trial_limits%rowtype;
  max_calls integer := 30;
  max_tokens integer := 30000;
  plan_expires_at timestamptz;
  observed_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand='teviq'
    or p_currency is null or p_currency not in ('INR','USD') or p_contract is null
    or p_paid_payment is null
  then return null; end if;

  -- The same workspace lock fences paid-cycle writes and future admission.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or exists (select from public.billing_subscriptions where brand_id=p_brand)
    or exists (select from public.billing_orders where brand_id=p_brand and status='activated')
  then return null; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and currency=p_currency and request_id=p_contract for share;
  if not found or (contract.commercial_version,contract.currency) not in (
    ('credit-subscription-inr-v2','INR'),('credit-subscription-usd-v1','USD')
  ) then return null; end if;

  select * into mandate from teviq_billing_private.regional_paid_mandates
    where brand_id=p_brand and revoked_at is null and not review_required for share;
  if not found or (mandate.owner_id,mandate.currency,mandate.commercial_version,mandate.provider_plan_id,to_jsonb(mandate.net_minor))
    is distinct from (contract.workspace_owner_id,contract.currency,contract.commercial_version,contract.provider_plan_id,
      contract.terms->'amountMinor')
  then return null; end if;

  perform 1 from public.client_workspace_owners
    where brand_id=p_brand and owner_user_id=contract.workspace_owner_id for share;
  if not found then return null; end if;
  perform 1 from teviq_billing_private.workspace_billing_country_bindings binding
    join teviq_billing_private.billing_country_policies policy
      on (policy.country_code,policy.policy_version,policy.currency)=(binding.country_code,binding.policy_version,binding.currency)
    where binding.brand_id=p_brand and
      (binding.business_id,binding.workspace_owner_id,binding.country_code,binding.policy_version,binding.currency)=
      (contract.business_id,contract.workspace_owner_id,contract.country_code,contract.policy_version,contract.currency)
      and policy.retired_at is null for share of binding,policy;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,contract.workspace_owner_id) is null
  then return null; end if;

  select * into safety from public.ai_trial_limits where brand_id=p_brand for share;
  if found and (not safety.enabled or safety.access_mode<>'paid' or safety.no_cap) then return null; end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where (provider_plan_id,commercial_version)=(contract.provider_plan_id,contract.commercial_version)
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  if not found or plan_expires_at is null then return null; end if;
  select * into cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=mandate.provider_subscription_id
    order by period_end desc,period_start desc limit 1 for share;
  if not found or (cycle.payment_id,cycle.currency,cycle.total_minor) is distinct from
      (p_paid_payment,mandate.currency,mandate.total_minor)
    or not exists (select from teviq_billing_private.regional_subscription_charge_receipts receipt
      where cycle.receipt_reference='sha256:'||receipt.body_digest
        and (cycle.provider_subscription_id,cycle.payment_id,cycle.invoice_id,cycle.currency,cycle.total_minor)=
          (receipt.provider_subscription_id,receipt.payment_id,receipt.invoice_id,receipt.currency,receipt.total_minor))
  then return null; end if;

  observed_at := clock_timestamp();
  if cycle.period_start>observed_at or cycle.provider_paid_at>observed_at
    or observed_at>=least(plan_expires_at,cycle.period_end+interval '48 hours')
  then return null; end if;
  -- Only an active signed cycle receives paid headroom. Preserve the
  -- smaller grace ceiling and all independently configured stricter limits.
  -- Provider-wide capacity, wallet caps, and funded admission stay separate.
  if observed_at < cycle.period_end then
    max_tokens := 100000;
  end if;
  if safety.brand_id is not null then
    if safety.starts_at is null or safety.starts_at>cycle.period_start or safety.ends_at is distinct from cycle.period_end
    then return null; end if;
    max_calls := least(max_calls,safety.max_calls_per_day);
    max_tokens := least(max_tokens,safety.max_tokens_per_day);
  end if;

  return jsonb_build_object(
    'contractRequestId',contract.request_id,'paidCyclePaymentId',cycle.payment_id,
    'commercialVersion',contract.commercial_version,'currency',contract.currency,
    'maxCallsPerDay',max_calls,'maxTokensPerDay',max_tokens
  );
end;
$$;
