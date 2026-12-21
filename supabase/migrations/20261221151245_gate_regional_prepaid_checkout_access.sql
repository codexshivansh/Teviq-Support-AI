-- Checkout is a read of an existing, exact order. It cannot create an order
-- or debit the payer. Lock subscription before workspace, as paid admission
-- already does, and evaluate the expiry against wall-clock time.
create function public.read_eligible_regional_prepaid_checkout(
  p_brand text, p_actor text, p_quote uuid, p_test_key_id text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  access_limit public.ai_trial_limits%rowtype;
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
  if not found then return null; end if;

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
  if not found or (subscription.owner_user_id,subscription.currency,subscription.plan_version,subscription.provider_plan_id,
      subscription.amount_paise) is distinct from (p_actor,contract.currency,contract.commercial_version,contract.provider_plan_id,
      (contract.terms->>'amountMinor')::integer)
    or subscription.provider_subscription_id is null or subscription.paid_until is null
    or subscription.access_started_at is null
    or subscription.review_required or subscription.renewal_charge_review_required or subscription.subscription_refund_review_required
  then return null; end if;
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
revoke all on function public.read_eligible_regional_prepaid_checkout(text,text,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_eligible_regional_prepaid_checkout(text,text,uuid,text) to service_role;
