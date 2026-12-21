-- Point 7 included principal evidence. A future paid admission must lock the
-- shared usage budget before calling this and atomically seal its allocations.
create function teviq_billing_private.resolve_signed_regional_paid_included_allowance(
  p_brand text,p_currency text,p_channel text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  paid_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  plan_expires_at timestamptz;
  observed_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand='teviq'
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('widget','whatsapp','instagram')
  then return null; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return null; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and currency=p_currency for share;
  if not found or contract.terms->'monthlyCredits' is distinct from '1000'::jsonb
    or jsonb_typeof(contract.terms->'channels') is distinct from 'array'
    or not (contract.terms->'channels' ? p_channel)
  then return null; end if;

  select * into mandate from teviq_billing_private.regional_paid_mandates
    where brand_id=p_brand and not review_required and revoked_at is null for share;
  if not found then return null; end if;

  -- Inspect the newest period even if its evidence is incomplete. The signed
  -- safety lookup verifies the exact Point 7 version, owner, country, mandate,
  -- original-currency charge, review, and absence of a competing subscription.
  select * into paid_cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=mandate.provider_subscription_id
    order by period_end desc,period_start desc limit 1 for share;
  if not found or paid_cycle.included_tokens<>1000000
    or teviq_billing_private.resolve_regional_paid_daily_safety(
      p_brand,p_currency,contract.request_id,paid_cycle.payment_id) is null
  then return null; end if;

  -- A still-overlapping legacy allowance or unresolved legacy hold requires
  -- reviewed migration. Earlier settled legacy history is left in its ledger.
  if exists (select from public.ai_usage_cycles legacy
    where legacy.brand_id=p_brand and legacy.period_start<paid_cycle.period_end and legacy.period_end>paid_cycle.period_start)
    or exists (select from public.ai_wallet_reservations
      where brand_id=p_brand and status in ('reserved','unknown'))
    or exists (select from public.ai_credit_accounts
      where brand_id=p_brand and (available_subpaise>0 or reserved_subpaise>0))
  then return null; end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where (provider_plan_id,commercial_version)=(contract.provider_plan_id,contract.commercial_version)
      and withdrawn_at is null for share;
  observed_at := clock_timestamp();
  if not found or plan_expires_at is null or paid_cycle.period_start>observed_at
    or paid_cycle.provider_paid_at>observed_at or observed_at>=least(paid_cycle.period_end,plan_expires_at)
  then return null; end if;

  return jsonb_build_object(
    'mode','active_paid','currency',paid_cycle.currency,'channel',p_channel,
    'contractRequestId',contract.request_id,'commercialVersion',contract.commercial_version,
    'paidCyclePaymentId',paid_cycle.payment_id,'periodStart',paid_cycle.period_start,'periodEnd',paid_cycle.period_end,
    'includedAllowanceTokens',paid_cycle.included_tokens,'evidenceBefore',least(paid_cycle.period_end,plan_expires_at)
  );
end;
$$;

revoke all on function teviq_billing_private.resolve_signed_regional_paid_included_allowance(text,text,text)
  from public,anon,authenticated,service_role;
