-- Read a saved Test Mode report against the original checkout account and
-- signed, posted recharge. Reporting never posts a credit or confirms a bank transfer.
create function public.read_regional_prepaid_settlement_evidence(
  p_brand text, p_quote uuid, p_report_day date, p_source_key_fingerprint text
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  recharge teviq_billing_private.regional_prepaid_orders%rowtype;
  captured_payment text;
  report public.razorpay_test_settlement_reports%rowtype;
  line jsonb;
  matching_lines integer;
begin
  if p_brand is null or p_brand = 'teviq' or p_quote is null
    or p_report_day is null or not isfinite(p_report_day)
    or p_source_key_fingerprint is null or p_source_key_fingerprint !~ '^[a-f0-9]{64}$'
  then return null; end if;

  select issued.* into recharge
  from teviq_billing_private.regional_prepaid_orders issued
  join teviq_billing_private.regional_prepaid_provider_order_claims claim
    on (claim.quote_id, claim.brand_id) = (issued.id, issued.brand_id)
  where (issued.id, issued.brand_id) = (p_quote, p_brand)
    and encode(sha256(convert_to(claim.provider_test_key_id, 'UTF8')), 'hex') = p_source_key_fingerprint;
  if not found then return null; end if;

  select credit.provider_payment_id into captured_payment
  from teviq_billing_private.regional_prepaid_credits credit
  join teviq_billing_private.regional_prepaid_capture_receipts receipt
    on (receipt.order_id, receipt.provider_payment_id) = (credit.order_id, credit.provider_payment_id)
  where credit.order_id = recharge.id and receipt.webhook_body_digest is not null;
  if not found then return jsonb_build_object('state','unposted'); end if;

  if exists (select from teviq_billing_private.regional_prepaid_adjustments adjustment
      where adjustment.order_id = recharge.id)
    or exists (select from public.razorpay_test_settlement_local_entries legacy
      where legacy.entry_type = 'payment' and legacy.entity_id = captured_payment)
    or exists (select from teviq_billing_private.regional_paid_cycles cycle
      where cycle.payment_id = captured_payment)
  then return jsonb_build_object('state','review'); end if;

  select * into report from public.razorpay_test_settlement_reports
  where source_key_fingerprint = p_source_key_fingerprint and report_day = p_report_day
  order by revision desc limit 1;
  if not found then return jsonb_build_object('state','report_unavailable'); end if;
  if report.needs_review then return jsonb_build_object('state','review'); end if;

  select count(*) into matching_lines
  from jsonb_array_elements(report.entries) as source(entry)
  where entry->>'entryType' = 'payment' and entry->>'entityId' = captured_payment;
  if matching_lines = 0 then return jsonb_build_object('state','unallocated'); end if;
  if matching_lines <> 1 or exists (
    select from public.razorpay_test_settlement_reports other
    where other.source_key_fingerprint = p_source_key_fingerprint
      and (
        (other.report_day <> p_report_day and other.entries @> jsonb_build_array(
          jsonb_build_object('entryType','payment','entityId',captured_payment,'settled',true,'onHold',false)
        ))
        or other.entries @> jsonb_build_array(
          jsonb_build_object('entryType','refund','paymentId',captured_payment)
        )
      )
  ) then return jsonb_build_object('state','review'); end if;

  select entry into line
  from jsonb_array_elements(report.entries) as source(entry)
  where entry->>'entryType' = 'payment' and entry->>'entityId' = captured_payment;
  if line->>'currency' is distinct from recharge.currency
    or line->>'orderId' is distinct from recharge.provider_order_id
    or line->>'amountMinor' is distinct from recharge.total_minor::text
    or coalesce(line->>'paymentId', captured_payment) <> captured_payment
    or line->>'debitMinor' is distinct from '0'
    or (line->>'creditMinor')::bigint > recharge.total_minor
  then return jsonb_build_object('state','review'); end if;
  if line->>'settled' <> 'true' or line->>'onHold' <> 'false'
  then return jsonb_build_object('state','pending'); end if;

  return jsonb_build_object(
    'state','matched', 'currency',recharge.currency, 'reportRevision',report.revision,
    'netMinor',recharge.net_minor::text, 'taxMinor',recharge.tax_minor::text,
    'grossMinor',recharge.total_minor::text, 'providerCreditMinor',line->>'creditMinor',
    'providerFeeMinor',line->>'feeMinor', 'providerFeeTaxMinor',line->>'taxMinor'
  );
end;
$$;

revoke all on function public.read_regional_prepaid_settlement_evidence(text,uuid,date,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_regional_prepaid_settlement_evidence(text,uuid,date,text) to service_role;
