-- Run after the regional funding-lot fixture in the same rollback.
do $allocation$
declare
  brand constant text := 'qa-regional-contract-india';
  global constant text := 'qa-regional-contract-global';
  lot constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e51';
  second_lot constant uuid := 'fe000000-0000-4000-8000-000000000004';
  first_call constant uuid := 'fe000000-0000-4000-8000-000000000002';
  second_call constant uuid := 'fe000000-0000-4000-8000-000000000003';
  third_call constant uuid := 'fe000000-0000-4000-8000-000000000005';
  digest constant text := repeat('e',64);
begin
  if has_function_privilege('service_role','teviq_billing_private.hold_regional_prepaid_tokens(text,text,uuid,uuid,bigint)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.finalize_regional_prepaid_tokens(text,text,uuid,uuid,bigint,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_allocations','select,insert,update,delete')
  then raise exception 'Private allocation records became directly app-accessible'; end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens) values
    (first_call,brand,current_date,'widget','fixture',350000),
    (second_call,brand,current_date,'widget','fixture',500000),
    (third_call,global,current_date,'widget','fixture',500000);
  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  ) values (second_lot,brand,'order_AllocationSecond','credit-recharge-inr-v2','INR',500000,10000,0,10000,'fixture');
  insert into teviq_billing_private.regional_prepaid_checkout_windows
  select second_lot,owner_id,access_mode,authorized_at,checkout_before
  from teviq_billing_private.regional_prepaid_checkout_windows where order_id=lot;
  insert into teviq_billing_private.regional_prepaid_capture_receipts (
    order_id,provider_payment_id,provider_event_id,webhook_body_digest,provider_payment_created_epoch,provider_event_created_epoch
  )
  select second_lot,'pay_AllocationSecond','evt_allocation_second',digest,provider_payment_created_epoch,provider_event_created_epoch
  from teviq_billing_private.regional_prepaid_capture_receipts where order_id=lot;
  insert into teviq_billing_private.regional_prepaid_credits(order_id,provider_payment_id)
  values(second_lot,'pay_AllocationSecond');

  if teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',first_call,lot,1) is distinct from 'unavailable'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',third_call,lot,1) is distinct from 'unavailable'
    or teviq_billing_private.hold_regional_prepaid_tokens(global,'INR',third_call,lot,1) is distinct from 'unavailable'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,lot,300000) is distinct from 'held'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,lot,300000) is distinct from 'already_held'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,lot,300001) is distinct from 'conflict'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,second_lot,50001) is distinct from 'usage_budget_exceeded'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,second_lot,50000) is distinct from 'held'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',second_call,lot,200001) is distinct from 'insufficient_lot_tokens'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',second_call,lot,200000) is distinct from 'held'
  then raise exception 'Regional holds violated identity, request ceiling, or lot capacity'; end if;

  if public.record_signed_regional_prepaid_adjustment(brand,'order_Window1','pay_Window1','INR',11800,
    'evt_allocation_adjustment','refund.processed','rfnd_AllocationPrimary',1,digest) is distinct from 'recorded'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,lot,0,null) is distinct from 'unavailable'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'USD',first_call,lot,0,digest) is distinct from 'unavailable'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,lot,300001,digest) is distinct from 'conflict'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,lot,150000,digest) is distinct from 'settled'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,lot,150000,digest) is distinct from 'already_finalized'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,second_lot,0,repeat('f',64)) is distinct from 'conflict'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'INR',first_call,second_lot,0,digest) is distinct from 'released'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',first_call,lot,300000) is distinct from 'already_finalized'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',second_call,lot,200000) is distinct from 'already_held'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'INR',second_call,second_lot,300000) is distinct from 'held'
  then raise exception 'Terminal evidence, adjustment preservation, or replay was lost'; end if;

  if not exists (select from teviq_billing_private.regional_prepaid_credits where order_id=lot)
    or not exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id=lot)
    or (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=first_call) is distinct from 350000::numeric
    or (select sum(actual_tokens) from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=first_call) is distinct from 150000::numeric
  then raise exception 'Posting, adjustments or held and settled amounts did not survive as audit facts'; end if;
end;
$allocation$;
