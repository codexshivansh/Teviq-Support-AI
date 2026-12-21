-- Private financial entitlement evidence for a future combined admission. This
-- grants no AI access, creates no usage record and checks no spending capacity.
create function teviq_billing_private.resolve_signed_regional_ai_grace(
  p_brand text, p_currency text, p_channel text
) returns jsonb language plpgsql volatile set search_path = ''
as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  evidence teviq_billing_private.regional_renewal_observations%rowtype;
  market jsonb;
  access_mode text;
  access_enabled boolean;
  plan_expires_at timestamptz;
  observed_at timestamptz;
  grace_ends_at timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_brand = 'teviq'
    or p_currency is null or p_currency not in ('INR','USD')
    or p_channel is null or p_channel not in ('widget','whatsapp','instagram')
  then return null; end if;

  -- Serialize with paid-cycle and renewal receipt/observation writes. Future
  -- regional-only admission takes this workspace lock before usage and lots.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or exists (select from public.billing_subscriptions where brand_id=p_brand)
    or exists (select from public.billing_orders where brand_id=p_brand and status='activated')
  then return null; end if;

  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and currency=p_currency for share;
  if not found or jsonb_typeof(contract.terms->'channels') is distinct from 'array'
    or not (contract.terms->'channels' ? p_channel)
  then return null; end if;
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where brand_id=p_brand and revoked_at is null and not review_required for share;
  if not found or (mandate.owner_id,mandate.currency,mandate.commercial_version,mandate.provider_plan_id,
    mandate.net_minor) is distinct from (contract.workspace_owner_id,contract.currency,
    contract.commercial_version,contract.provider_plan_id,(contract.terms->>'amountMinor')::integer)
  then return null; end if;

  perform 1 from public.client_workspace_owners
    where brand_id=p_brand and owner_user_id=contract.workspace_owner_id for share;
  if not found then return null; end if;
  perform 1 from teviq_billing_private.workspace_billing_country_bindings
    where brand_id=p_brand and workspace_owner_id=contract.workspace_owner_id
      and (country_code,policy_version,currency,business_id) =
        (contract.country_code,contract.policy_version,contract.currency,contract.business_id) for share;
  if not found then return null; end if;
  perform 1 from teviq_billing_private.billing_country_policies
    where (country_code,policy_version,currency)=(contract.country_code,contract.policy_version,contract.currency)
      and retired_at is null for share;
  if not found then return null; end if;
  market := public.resolve_reviewed_workspace_billing_market(p_brand,contract.workspace_owner_id);
  if (market->>'policyVersion',market->>'currency') is distinct from (contract.policy_version,contract.currency)
  then return null; end if;

  select enabled, ai_trial_limits.access_mode into access_enabled, access_mode
    from public.ai_trial_limits where brand_id=p_brand for share;
  if found and (not access_enabled or access_mode<>'paid') then return null; end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where (provider_plan_id,commercial_version)=(contract.provider_plan_id,contract.commercial_version)
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  if not found then return null; end if;

  -- Examine the latest recorded cycle even if its receipt is incomplete; older
  -- paid evidence may not reopen access after a newer paid cycle exists.
  select * into cycle from teviq_billing_private.regional_paid_cycles
    where provider_subscription_id=mandate.provider_subscription_id
    order by period_end desc, period_start desc limit 1 for share;
  if not found or (cycle.currency,cycle.total_minor) is distinct from (mandate.currency,mandate.total_minor)
    or not exists (
      select from teviq_billing_private.regional_subscription_charge_receipts receipt
      where cycle.receipt_reference='sha256:'||receipt.body_digest
        and (cycle.provider_subscription_id,cycle.payment_id,cycle.invoice_id,cycle.currency,cycle.total_minor) =
          (receipt.provider_subscription_id,receipt.payment_id,receipt.invoice_id,receipt.currency,receipt.total_minor)
    )
  then return null; end if;
  observed_at := clock_timestamp();
  grace_ends_at := cycle.period_end+interval '48 hours';
  if plan_expires_at is null or observed_at<cycle.period_end or observed_at>=least(grace_ends_at,plan_expires_at)
  then return null; end if;

  select failure.* into evidence
    from teviq_billing_private.regional_renewal_observations failure
    join teviq_billing_private.regional_renewal_receipts signed
      on (signed.body_digest,signed.paid_payment_id,signed.provider_status,signed.provider_observed_at) =
        (failure.receipt_digest,failure.paid_payment_id,failure.provider_status,failure.provider_observed_at)
    where failure.paid_payment_id=cycle.payment_id
      and (signed.provider_subscription_id,signed.provider_plan_id,signed.first_debit_at) =
        (mandate.provider_subscription_id,mandate.provider_plan_id,mandate.first_debit_at)
      and (signed.event_kind,signed.provider_status) in (('subscription.pending','pending'),('subscription.halted','halted'))
      and failure.provider_observed_at between cycle.period_end and observed_at
    order by failure.provider_observed_at desc, failure.receipt_digest limit 1;

  if not found or exists (
    select from teviq_billing_private.regional_subscription_charge_receipts charge
    where charge.provider_subscription_id=mandate.provider_subscription_id
      and charge.invoice_id=evidence.failed_invoice_id
  ) or exists (
    select from teviq_billing_private.regional_renewal_observations newer
    where newer.paid_payment_id=cycle.payment_id and newer.provider_observed_at<=observed_at
      and (newer.provider_observed_at>evidence.provider_observed_at or
        (newer.provider_observed_at=evidence.provider_observed_at and
          (newer.provider_status not in ('pending','halted') or
            newer.failed_invoice_id is distinct from evidence.failed_invoice_id)))
  ) or exists (
    -- A subsequent authenticated lifecycle delivery awaiting verification
    -- may have closed grace. Wait for it rather than dispatch on stale evidence.
    select from teviq_billing_private.regional_renewal_receipts received
    where received.provider_subscription_id=mandate.provider_subscription_id
      and (received.paid_payment_id is null or received.paid_payment_id=cycle.payment_id)
      and received.provider_observed_at between evidence.provider_observed_at and observed_at
      and not exists (
        select from teviq_billing_private.regional_renewal_observations verified
        where (verified.receipt_digest,verified.paid_payment_id,verified.provider_status,verified.provider_observed_at) =
          (received.body_digest,received.paid_payment_id,received.provider_status,received.provider_observed_at)
      )
  ) or clock_timestamp()>=least(grace_ends_at,plan_expires_at)
  then return null; end if;

  return jsonb_build_object(
    'mode','prepaid_only_grace','currency',p_currency,'channel',p_channel,
    'contractRequestId',contract.request_id,'paidCyclePaymentId',cycle.payment_id,
    'signedRenewalDigest',evidence.receipt_digest,'graceEndsAt',grace_ends_at,
    'evidenceBefore',least(grace_ends_at,plan_expires_at)
  );
end;
$$;

revoke all on function teviq_billing_private.resolve_signed_regional_ai_grace(text,text,text)
  from public,anon,authenticated,service_role;
