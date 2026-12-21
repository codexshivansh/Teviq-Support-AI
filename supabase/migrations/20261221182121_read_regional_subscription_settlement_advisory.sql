-- The recurring charge journal does not retain the Test Mode merchant or key
-- used to verify a payment. A saved reconciliation report has a source key
-- fingerprint but no independent transfer currency or FX basis. Keep these
-- records unassociated until reviewed evidence covers those boundaries.
create function teviq_billing_private.read_regional_subscription_settlement_advisory(
  p_brand text,p_from timestamptz,p_before timestamptz
) returns jsonb language plpgsql stable set search_path='' set timezone='UTC' as $$
declare
  currency_groups jsonb;
begin
  if p_brand is null or p_brand='teviq' or p_from is null or p_before is null
    or not isfinite(p_from) or not isfinite(p_before) or p_from>=p_before
    or not exists (select from public.brands where id=p_brand)
  then return null; end if;

  -- Use invoice paid-at for stored cycles. Signed receipts with no cycle
  -- have only a receipt timestamp and remain a separate review count.
  with cycles as (
    select cycle.currency,cycle.total_minor,mandate.net_minor,mandate.tax_minor,
      case
        when receipt.payment_id is null then 'signed_receipt_missing'
        when (receipt.provider_subscription_id,receipt.invoice_id,receipt.currency,receipt.total_minor,'sha256:'||receipt.body_digest)
          is distinct from (cycle.provider_subscription_id,cycle.invoice_id,cycle.currency,cycle.total_minor,cycle.receipt_reference)
          or (cycle.currency,cycle.total_minor) is distinct from (mandate.currency,mandate.total_minor)
          or exists (select from public.razorpay_test_settlement_local_entries legacy
            where legacy.entry_type='payment' and legacy.entity_id=cycle.payment_id)
          or exists (select from public.billing_subscription_payments legacy where legacy.invoice_id=cycle.invoice_id)
          or exists (select from teviq_billing_private.regional_prepaid_capture_receipts prepaid
            where prepaid.provider_payment_id=cycle.payment_id)
          or exists (select from teviq_billing_private.regional_prepaid_credits prepaid
            where prepaid.provider_payment_id=cycle.payment_id)
          or exists (select from teviq_billing_private.regional_paid_mandate_reviews setup
            where setup.authorization_payment_id=cycle.payment_id)
        then 'charge_conflict'
        else 'signed_cycle'
      end as state
    from teviq_billing_private.regional_paid_mandates mandate
    join teviq_billing_private.regional_paid_cycles cycle on cycle.provider_subscription_id=mandate.provider_subscription_id
    left join teviq_billing_private.regional_subscription_charge_receipts receipt on receipt.payment_id=cycle.payment_id
    where mandate.brand_id=p_brand and cycle.provider_paid_at>=p_from and cycle.provider_paid_at<p_before
  ), receipt_only as (
    select receipt.currency,null::integer as total_minor,null::integer as net_minor,null::integer as tax_minor,
      'signed_receipt_without_cycle'::text as state
    from teviq_billing_private.regional_paid_mandates mandate
    join teviq_billing_private.regional_subscription_charge_receipts receipt
      on receipt.provider_subscription_id=mandate.provider_subscription_id
    where mandate.brand_id=p_brand and receipt.received_at>=p_from and receipt.received_at<p_before
      and not exists (select from teviq_billing_private.regional_paid_cycles cycle
        where cycle.payment_id=receipt.payment_id)
  ), groups as (
    select observations.currency,count(*) filter(where state='signed_cycle') as signed_cycles,
      count(*) filter(where state='signed_receipt_missing') as missing_receipts,
      count(*) filter(where state='charge_conflict') as conflicts,
      count(*) filter(where state='signed_receipt_without_cycle') as receipts_without_cycle,
      coalesce(sum(total_minor) filter(where state='signed_cycle'),0) as signed_gross,
      coalesce(sum(net_minor) filter(where state='signed_cycle'),0) as mandate_net,
      coalesce(sum(tax_minor) filter(where state='signed_cycle'),0) as mandate_tax
    from (select * from cycles union all select * from receipt_only) observations
    group by observations.currency
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'originalCurrency',currency,
    'signedCycleCount',signed_cycles::text,'signedGrossMinor',signed_gross::text,
    'mandateNetMinor',mandate_net::text,'mandateTaxMinor',mandate_tax::text,
    'cyclesMissingSignedReceipt',missing_receipts::text,'chargeConflicts',conflicts::text,
    'signedReceiptsWithoutCycle',receipts_without_cycle::text
  ) order by currency),'[]'::jsonb) into currency_groups from groups;

  return jsonb_build_object(
    'from',p_from,'before',p_before,
    'settlementState','unallocated','settlementCurrency',null,
    'missingEvidence',jsonb_build_array(
      'charge_report_account_binding','payment_creation_and_order_identity','settlement_currency_and_fx_basis'
    ),
    'originalCurrencyCharges',currency_groups
  );
end;
$$;

revoke all on function teviq_billing_private.read_regional_subscription_settlement_advisory(text,timestamptz,timestamptz)
  from public,anon,authenticated,service_role;
