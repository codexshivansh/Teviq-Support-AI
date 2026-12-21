do $regional_settlement_advisory$
declare
  brand constant text := 'regional-admission-native';
  other_brand constant text := 'settlement-advisory-legacy';
  subscription constant text := 'sub_AdmissionNative';
  paid_at timestamptz;
  observed_at constant timestamptz := clock_timestamp();
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  net constant integer := case currency when 'USD' then 1999 else 99900 end;
  tax constant integer := case currency when 'USD' then 100 else 10000 end;
  gross constant integer := net+tax;
  first_result jsonb;
  result jsonb;
  group_result jsonb;
  report_entries jsonb;
  report_count bigint;
  receipt_count bigint;
  cycle_count bigint;
begin
  select provider_paid_at into strict paid_at from teviq_billing_private.regional_paid_cycles where payment_id='pay_AdmissionNative';
  insert into public.brands(id,brand_name,brand_category,support_language)
    values(other_brand,'Legacy finance QA','Software','English');

  insert into teviq_billing_private.regional_paid_cycles
    (payment_id,invoice_id,provider_subscription_id,currency,total_minor,included_tokens,
      period_start,period_end,provider_paid_at,receipt_reference)
  values ('pay_FinanceMissing','inv_FinanceMissing',subscription,currency,gross,1000000,
      paid_at+interval '1 day',paid_at+interval '31 days',paid_at+interval '1 day','historical-source-reference'),
    ('pay_FinanceConflict','inv_FinanceConflict',subscription,currency,gross,1000000,
      paid_at+interval '2 days',paid_at+interval '32 days',paid_at+interval '2 days','sha256:'||repeat('e',64));
  if public.record_regional_subscription_charge_receipt(brand,subscription,'plan_AdmissionNative',
      'pay_FinanceConflict','inv_FinanceConflict',currency,gross,'evt_FinanceConflict',repeat('d',64))->>'status'
      is distinct from 'ready'
    or public.record_regional_subscription_charge_receipt(brand,subscription,'plan_AdmissionNative',
      'pay_FinanceDeferred','inv_FinanceDeferred',currency,gross,'evt_FinanceDeferred',repeat('f',64))->>'status'
      is distinct from 'ready'
  then raise exception 'Could not prepare an incomplete signed recurring charge fixture'; end if;

  first_result := teviq_billing_private.read_regional_subscription_settlement_advisory(brand,paid_at,observed_at+interval '1 second');
  group_result := first_result#>'{originalCurrencyCharges,0}';
  if (first_result->>'settlementState',first_result->'settlementCurrency') is distinct from ('unallocated','null'::jsonb)
    or group_result is distinct from jsonb_build_object(
      'originalCurrency',currency,'signedCycleCount','1','signedGrossMinor',gross::text,
      'mandateNetMinor',net::text,'mandateTaxMinor',tax::text,
      'cyclesMissingSignedReceipt','1','chargeConflicts','1','signedReceiptsWithoutCycle','1')
  then raise exception 'Exact original-currency charge evidence was misclassified: %',first_result; end if;

  select public.normalize_razorpay_test_settlement_report(jsonb_build_array(jsonb_build_object(
    'entryType','payment','entityId','pay_AdmissionNative','paymentId','pay_AdmissionNative','orderId','order_SamePaymentFixture',
    'currency',currency,'amountMinor',gross::text,'creditMinor',(gross-20)::text,'debitMinor','0',
    'feeMinor','20','taxMinor','3','createdAt',floor(extract(epoch from paid_at))::bigint,
    'settledAt',floor(extract(epoch from clock_timestamp()-interval '1 day'))::bigint,'settlementId','setl_FinanceFixture',
    'onHold',false,'settled',true
  ))) into report_entries;
  insert into public.razorpay_test_settlement_reports(source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (repeat('1',64),current_date-1,1,clock_timestamp(),false,report_entries),
    (repeat('2',64),current_date-1,1,clock_timestamp(),true,
      jsonb_build_array(report_entries->0||jsonb_build_object('currency',case currency when 'INR' then 'USD' else 'INR' end)));
  select count(*) into report_count from public.razorpay_test_settlement_reports;
  select count(*) into receipt_count from teviq_billing_private.regional_subscription_charge_receipts;
  select count(*) into cycle_count from teviq_billing_private.regional_paid_cycles;
  result := teviq_billing_private.read_regional_subscription_settlement_advisory(brand,paid_at,observed_at+interval '1 second');
  if result is distinct from first_result or result ? 'providerFeeMinor' or result ? 'providerCreditMinor'
    or result::text ~ 'pay_AdmissionNative|order_SamePaymentFixture|setl_FinanceFixture'
  then raise exception 'A coincidental saved report changed signed-charge or settlement evidence'; end if;

  if teviq_billing_private.read_regional_subscription_settlement_advisory(other_brand,paid_at,observed_at)
      ->'originalCurrencyCharges' is distinct from '[]'::jsonb
    or teviq_billing_private.read_regional_subscription_settlement_advisory(brand,paid_at-interval '1 second',paid_at)
      ->'originalCurrencyCharges' is distinct from '[]'::jsonb
    or teviq_billing_private.read_regional_subscription_settlement_advisory('unscoped-workspace',paid_at,observed_at) is not null
    or teviq_billing_private.read_regional_subscription_settlement_advisory(brand,paid_at,'infinity') is not null
  then raise exception 'Exact workspace or half-open observation boundary failed'; end if;

  insert into public.billing_orders(id,brand_id,owner_user_id,provider_order_id,plan_version,amount_paise,currency,
    duration_days,max_calls_per_day,max_tokens_per_day,features,status,provider_payment_id,activated_at)
  values(gen_random_uuid(),other_brand,'user_FinanceLegacy','order_FinanceLegacy','fixture',12000,'INR',
    30,10,30000,'[]','activated','pay_AdmissionNative',paid_at);
  result := teviq_billing_private.read_regional_subscription_settlement_advisory(brand,paid_at,observed_at+interval '1 second');
  if result#>>'{originalCurrencyCharges,0,chargeConflicts}' is distinct from '2'
    or result#>>'{originalCurrencyCharges,0,signedGrossMinor}' is distinct from '0'
  then raise exception 'A legacy payment identity collision remained in signed charge totals'; end if;

  if report_count<>(select count(*) from public.razorpay_test_settlement_reports)
    or receipt_count<>(select count(*) from teviq_billing_private.regional_subscription_charge_receipts)
    or cycle_count<>(select count(*) from teviq_billing_private.regional_paid_cycles)
    or exists (select from unnest(array['anon','authenticated','service_role']) app_role
      where has_function_privilege(app_role,
        'teviq_billing_private.read_regional_subscription_settlement_advisory(text,timestamptz,timestamptz)','execute'))
  then raise exception 'The advisory mutated evidence or granted access'; end if;
end;
$regional_settlement_advisory$;
