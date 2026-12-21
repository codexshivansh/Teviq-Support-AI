-- Run with the historical timing and review cases in the lifecycle rollback.
do $funding_lot$
declare
  india constant text := 'qa-regional-contract-india';
  global constant text := 'qa-regional-contract-global';
  timely constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e51';
  late constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e52';
  historic constant uuid := 'eeeeeeee-eeee-eeee-eeee-000000000026';
  usd constant uuid := 'fe000000-0000-4000-8000-000000000001';
  test_at bigint := floor(extract(epoch from clock_timestamp()))-60;
begin
  if has_function_privilege('anon','teviq_billing_private.lock_regional_prepaid_funding_lot(text,text,uuid)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.lock_regional_prepaid_funding_lot(text,text,uuid)','execute')
    or has_function_privilege('service_role','teviq_billing_private.lock_regional_prepaid_funding_lot(text,text,uuid)','execute')
  then raise exception 'The lot helper is an app-callable admission path'; end if;

  if teviq_billing_private.lock_regional_prepaid_funding_lot(india,'INR',timely) is distinct from 500000::bigint
    or teviq_billing_private.lock_regional_prepaid_funding_lot(india,'USD',timely) is not null
    or teviq_billing_private.lock_regional_prepaid_funding_lot(global,'INR',timely) is not null
    or teviq_billing_private.lock_regional_prepaid_funding_lot(india,'INR',late) is not null
  then raise exception 'Timely, late, currency or tenant lot proof was misclassified'; end if;

  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  ) values
    (historic,india,'order_HistoricLot','credit-recharge-inr-v2','INR',500000,10000,0,10000,'fixture-old'),
    (usd,global,'order_FundingLotUsd','credit-recharge-usd-v1','USD',1253133,500,0,500,'fixture-usd');
  insert into teviq_billing_private.regional_prepaid_capture_receipts (
    order_id,provider_payment_id,provider_event_id,webhook_body_digest,provider_payment_created_epoch,provider_event_created_epoch
  ) values
    (historic,'pay_FundingHistoric','evt_funding_historic',null,null,null),
    (usd,'pay_FundingLotUsd','evt_funding_lot_usd',repeat('d',64),test_at+5,test_at+10);
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (usd,'user_RegionalContractglobal','paid',to_timestamp(test_at),to_timestamp(test_at+30));
  insert into teviq_billing_private.regional_prepaid_credits (order_id,provider_payment_id) values
    (historic,'pay_FundingHistoric'),(usd,'pay_FundingLotUsd');
  if teviq_billing_private.lock_regional_prepaid_funding_lot(india,'INR',historic) is not null
    or teviq_billing_private.lock_regional_prepaid_funding_lot(global,'USD',usd) is distinct from 1253133::bigint
  then raise exception 'Historical incomplete evidence or fractional USD principal was lost'; end if;

  if public.record_signed_regional_prepaid_adjustment(global,'order_FundingLotUsd','pay_FundingLotUsd','USD',500,
    'evt_funding_lot_adjusted','refund.processed','rfnd_FundingLotUsd',1,repeat('d',64))
    is distinct from 'recorded'
    or teviq_billing_private.lock_regional_prepaid_funding_lot(global,'USD',usd) is not null
    or not exists (select from teviq_billing_private.regional_prepaid_credits where order_id=usd)
  then raise exception 'A signed adjustment failed to fence the lot while retaining the historical credit'; end if;
end;
$funding_lot$;
