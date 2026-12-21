-- The preceding checkout-window fixture posted only the first signed recharge.
do $settlement$
declare
  brand constant text := 'qa-regional-contract-india';
  quote constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e51';
  report_day constant date := '2026-01-10';
  source_key constant text := encode(sha256(convert_to('rzp_test_Fixture','UTF8')),'hex');
  other_key constant text := repeat('f',64);
  line jsonb := '{
    "entryType":"payment","entityId":"pay_Window1","currency":"INR","amountMinor":"11800",
    "creditMinor":"11500","debitMinor":"0","feeMinor":"300","taxMinor":"45",
    "onHold":false,"settled":true,"createdAt":1768050000,"settledAt":1768050010,
    "settlementId":"setl_Regional","paymentId":null,"orderId":"order_Window1"
  }'::jsonb;
  result jsonb;
begin
  select line || jsonb_build_object(
    'createdAt', receipt.provider_payment_created_epoch,
    'settledAt', receipt.provider_event_created_epoch + 1
  ) into line
  from teviq_billing_private.regional_prepaid_capture_receipts receipt where order_id=quote;
  if has_function_privilege('authenticated','public.read_regional_prepaid_settlement_evidence(text,uuid,date,text)','execute')
    or not has_function_privilege('service_role','public.read_regional_prepaid_settlement_evidence(text,uuid,date,text)','execute')
  then raise exception 'Unexpected settlement reader permissions'; end if;

  if public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,other_key) is not null
    or public.read_regional_prepaid_settlement_evidence('other',quote,report_day,source_key) is not null
    or public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key)->>'state'
      is distinct from 'report_unavailable'
    or public.read_regional_prepaid_settlement_evidence(
      brand,'12425c05-6d6b-443a-ba44-4482b4c55e52',report_day,source_key)->>'state' is distinct from 'unposted'
  then raise exception 'Settlement scope, capture prerequisite or missing report handling failed'; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values
    (other_key,report_day,1,clock_timestamp(),false,jsonb_build_array(line)),
    (source_key,report_day,1,clock_timestamp(),false,
      jsonb_build_array(line || '{"settled":false,"onHold":true,"settledAt":null,"settlementId":null}'::jsonb));
  if public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key)->>'state'
    is distinct from 'pending' then raise exception 'A pending report or another provider key matched'; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (source_key,report_day,2,clock_timestamp(),false,jsonb_build_array(line || '{"currency":"USD"}'::jsonb));
  if public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key)->>'state'
    is distinct from 'review' then raise exception 'Wrong original currency matched'; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (source_key,report_day,3,clock_timestamp(),false,
    jsonb_build_array(line || jsonb_build_object('settledAt',(line->>'createdAt')::bigint)));
  if public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key)->>'state'
    is distinct from 'review' then raise exception 'Settlement preceding capture matched'; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (source_key,report_day,4,clock_timestamp(),false,jsonb_build_array(line));
  result := public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key);
  if result is distinct from '{
    "state":"matched","currency":"INR","reportRevision":4,"netMinor":"10000","taxMinor":"1800",
    "grossMinor":"11800","providerCreditMinor":"11500","providerFeeMinor":"300","providerFeeTaxMinor":"45"
  }'::jsonb then raise exception 'Exact signed and posted report did not match: %', result; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (source_key,report_day+1,1,clock_timestamp(),true,jsonb_build_array(line));
  if public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key)->>'state'
    is distinct from 'review' then raise exception 'Duplicate payment across report days matched'; end if;
end;
$settlement$;

-- Use the bound USD order from the one-shot dispatch fixture.
do $usd_settlement$
declare
  brand constant text := 'qa-regional-contract-global';
  quote constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e31';
  report_day constant date := '2026-01-12';
  source_key constant text := encode(sha256(convert_to('rzp_test_Fixture','UTF8')),'hex');
  at_epoch constant bigint := floor(extract(epoch from clock_timestamp()));
  result jsonb;
begin
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (quote,'user_RegionalContractglobal','paid',to_timestamp(at_epoch-60),to_timestamp(at_epoch-10));
  if public.record_verified_regional_prepaid_capture(brand,'order_ClaimRecovered','pay_RegionalUSDSettlement',
    'USD',500,'evt_regional_usd_settlement',repeat('b',64),at_epoch-50,at_epoch-20) is distinct from 'recorded'
    or public.post_verified_regional_prepaid_capture(quote,brand,'order_ClaimRecovered','pay_RegionalUSDSettlement',
      'credit-recharge-usd-v1','USD',500) is distinct from 'posted'
  then raise exception 'USD settlement fixture could not post the signed capture'; end if;

  insert into public.razorpay_test_settlement_reports
    (source_key_fingerprint,report_day,revision,observed_at,needs_review,entries)
  values (source_key,report_day,1,clock_timestamp(),false,jsonb_build_array(jsonb_build_object(
    'entryType','payment','entityId','pay_RegionalUSDSettlement','currency','USD','amountMinor','500',
    'creditMinor','480','debitMinor','0','feeMinor','20','taxMinor','2','onHold',false,'settled',true,
    'createdAt',at_epoch-50,'settledAt',at_epoch-15,'settlementId','setl_RegionalUSD',
    'paymentId',null,'orderId','order_ClaimRecovered'
  )));
  result := public.read_regional_prepaid_settlement_evidence(brand,quote,report_day,source_key);
  if result is distinct from '{
    "state":"matched","currency":"USD","reportRevision":1,"netMinor":"500","taxMinor":"0",
    "grossMinor":"500","providerCreditMinor":"480","providerFeeMinor":"20","providerFeeTaxMinor":"2"
  }'::jsonb then raise exception 'USD settlement amounts were changed or rejected: %',result; end if;
end;
$usd_settlement$;
