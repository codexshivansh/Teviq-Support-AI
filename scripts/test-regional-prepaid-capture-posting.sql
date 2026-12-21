-- Run after the regional contract fixture in the same rollback transaction.
insert into teviq_billing_private.regional_prepaid_orders
  (id, brand_id, provider_order_id, price_version, currency, credit_tokens, net_minor, tax_minor, total_minor, quote_evidence_reference)
values
  ('12425c05-6d6b-443a-ba44-4482b4c55e01','qa-regional-contract-india','order_RegionalIndia1','credit-recharge-inr-v2','INR',500000,10000,1800,11800,'qa-india'),
  ('12425c05-6d6b-443a-ba44-4482b4c55e02','qa-regional-contract-global','order_RegionalGlobal1','credit-recharge-usd-v1','USD',1253133,500,0,500,'qa-global'),
  ('12425c05-6d6b-443a-ba44-4482b4c55e03','qa-regional-contract-global','order_RegionalGlobal2','credit-recharge-usd-v1','USD',1253133,500,0,500,'qa-global-second');

do $privileges$
begin
  if has_function_privilege('anon','public.post_verified_regional_prepaid_capture(uuid,text,text,text,text,text,bigint)','execute')
    or has_function_privilege('authenticated','public.record_verified_regional_prepaid_adjustment(text,text,text,text,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_credits','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_orders','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_capture_receipts','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_adjustments','select,insert,update,delete')
  then raise exception 'Regional prepaid state leaked to an app role'; end if;
end;
$privileges$;

set role service_role;
do $receipt_required$
begin
  if public.post_verified_regional_prepaid_capture(
      '12425c05-6d6b-443a-ba44-4482b4c55e01','qa-regional-contract-india','order_RegionalIndia1',
      'pay_India1','credit-recharge-inr-v2','INR',11800) <> 'capture_receipt_required'
  then raise exception 'Unsigned capture evidence posted a credit'; end if;
end;
$receipt_required$;
reset role;

insert into teviq_billing_private.regional_prepaid_capture_receipts (order_id, provider_payment_id, provider_event_id)
values
  ('12425c05-6d6b-443a-ba44-4482b4c55e01','pay_India1','evt_regional_india'),
  ('12425c05-6d6b-443a-ba44-4482b4c55e02','pay_Global1','evt_regional_global'),
  ('12425c05-6d6b-443a-ba44-4482b4c55e03','pay_India1','evt_regional_global_second');

set role service_role;
do $posting$
declare
  india constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e01';
  global_first constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e02';
  global_second constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e03';
  india_brand constant text := 'qa-regional-contract-india';
  global_brand constant text := 'qa-regional-contract-global';
begin
  if public.post_verified_regional_prepaid_capture(india,global_brand,'order_RegionalIndia1','pay_India1','credit-recharge-inr-v2','INR',11800)
      <> 'capture_mismatch'
    or public.post_verified_regional_prepaid_capture(india,india_brand,'order_RegionalIndia1','pay_India1','credit-recharge-inr-v2','USD',11800)
      <> 'capture_mismatch'
    or public.post_verified_regional_prepaid_capture(india,india_brand,'order_RegionalIndia1','pay_India1','credit-recharge-inr-v2','INR',11801)
      <> 'capture_mismatch'
    or public.post_verified_regional_prepaid_capture(india,india_brand,'order_RegionalIndia1','pay_India1','credit-recharge-usd-v1','INR',11800)
      <> 'capture_mismatch'
  then raise exception 'Altered capture was accepted'; end if;

  if public.post_verified_regional_prepaid_capture(india,india_brand,'order_RegionalIndia1','pay_India1','credit-recharge-inr-v2','INR',11800)
      <> 'posted' then raise exception 'INR capture was not posted'; end if;
  if public.post_verified_regional_prepaid_capture(india,india_brand,'order_RegionalIndia1','pay_India1','credit-recharge-inr-v2','INR',11800)
      <> 'already_posted' then raise exception 'INR capture replay changed the result'; end if;
  if public.post_verified_regional_prepaid_capture(global_second,global_brand,'order_RegionalGlobal2','pay_India1','credit-recharge-usd-v1','USD',500)
      <> 'payment_conflict' then raise exception 'One payment funded two regional orders'; end if;
  if public.post_verified_regional_prepaid_capture(global_first,global_brand,'order_RegionalGlobal1','pay_Global1','credit-recharge-usd-v1','USD',500)
      <> 'posted' then raise exception 'USD capture was not posted'; end if;

  if public.record_verified_regional_prepaid_adjustment(global_brand,'order_RegionalGlobal1','pay_Global1','INR','evt_regional_dispute','dispute')
      <> 'adjustment_mismatch' then raise exception 'Wrong original currency was accepted'; end if;
  if public.record_verified_regional_prepaid_adjustment(global_brand,'order_RegionalGlobal1','pay_Global1','USD','evt_regional_dispute','dispute')
      <> 'recorded' then raise exception 'Post-capture dispute was lost'; end if;
  if public.record_verified_regional_prepaid_adjustment(global_brand,'order_RegionalGlobal1','pay_Global1','USD','evt_regional_dispute','dispute')
      <> 'already_recorded' then raise exception 'Dispute replay was not exact'; end if;
  if public.record_verified_regional_prepaid_adjustment(global_brand,'order_RegionalGlobal2','pay_Global2','USD','evt_regional_dispute','dispute')
      <> 'adjustment_conflict' then raise exception 'A provider event crossed orders'; end if;
  if public.record_verified_regional_prepaid_adjustment(global_brand,'order_RegionalGlobal2','pay_Global2','USD','evt_regional_refund','refund')
      <> 'recorded' then raise exception 'Pre-capture refund was lost'; end if;
  if public.post_verified_regional_prepaid_capture(global_second,global_brand,'order_RegionalGlobal2','pay_Global2','credit-recharge-usd-v1','USD',500)
      <> 'adjustment_review_required' then raise exception 'Posting ignored a prior refund'; end if;
  if public.post_verified_regional_prepaid_capture(global_first,global_brand,'order_RegionalGlobal1','pay_Global1','credit-recharge-usd-v1','USD',500)
      <> 'adjustment_review_required' then raise exception 'Replay hid the dispute'; end if;
end;
$posting$;
reset role;

do $retained$
begin
  if (select count(*) from teviq_billing_private.regional_prepaid_credits
      where provider_payment_id in ('pay_India1','pay_Global1','pay_Global2')) <> 2
    or (select count(*) from teviq_billing_private.regional_prepaid_adjustments
      where provider_event_id in ('evt_regional_dispute','evt_regional_refund')) <> 2
  then raise exception 'Original credit or adjustment history was overwritten'; end if;
end;
$retained$;

insert into teviq_billing_private.regional_prepaid_orders
  (id, brand_id, provider_order_id, price_version, currency, credit_tokens, net_minor, tax_minor, total_minor, quote_evidence_reference)
values
  ('12425c05-6d6b-443a-ba44-4482b4c55e04','qa-regional-contract-india','order_RegionalSigned1','credit-recharge-inr-v2','INR',500000,10000,1800,11800,'qa-signed-india'),
  ('12425c05-6d6b-443a-ba44-4482b4c55e05','qa-regional-contract-global','order_RegionalSigned2','credit-recharge-usd-v1','USD',1253133,500,0,500,'qa-signed-global');

do $capture_privileges$
begin
  if has_function_privilege('anon','public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)','execute')
    or has_function_privilege('authenticated','public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)','execute')
  then raise exception 'Regional capture ingestion leaked to a browser role'; end if;
end;
$capture_privileges$;

set role service_role;
do $capture$
declare
  india constant text := 'qa-regional-contract-india';
  global constant text := 'qa-regional-contract-global';
  digest constant text := repeat('a',64);
begin
  if public.record_verified_regional_prepaid_capture(global,'order_RegionalSigned1','pay_SignedIndia','INR',11800,'evt_regional_capture',digest)
    <> 'unmatched' then raise exception 'Capture crossed workspace scope'; end if;
  if public.record_verified_regional_prepaid_capture(india,'order_RegionalSigned1','pay_SignedIndia','USD',11800,'evt_regional_capture',digest)
    <> 'capture_mismatch' then raise exception 'Capture crossed original currency'; end if;
  if public.record_verified_regional_prepaid_capture(india,'order_RegionalSigned1','pay_SignedIndia','INR',11801,'evt_regional_capture',digest)
    <> 'capture_mismatch' then raise exception 'Capture accepted altered payable amount'; end if;
  if public.record_verified_regional_prepaid_capture(india,'order_RegionalSigned1','pay_SignedIndia','INR',11800,'evt_regional_capture',digest)
    <> 'recorded' then raise exception 'Valid capture was not recorded'; end if;
  if public.record_verified_regional_prepaid_capture(india,'order_RegionalSigned1','pay_SignedIndia','INR',11800,'evt_different_header',digest)
    <> 'already_recorded' then raise exception 'Unsigned event header changed receipt identity'; end if;
  if public.record_verified_regional_prepaid_capture(india,'order_RegionalSigned1','pay_Other','INR',11800,'evt_different_header',repeat('b',64))
    <> 'capture_conflict' then raise exception 'Stored capture was replaced'; end if;
  if public.record_verified_regional_prepaid_capture(global,'order_RegionalSigned2','pay_SignedGlobal','USD',500,'evt_regional_capture',repeat('b',64))
    <> 'capture_conflict' then raise exception 'Provider delivery crossed orders'; end if;
  if public.record_verified_regional_prepaid_capture(global,'order_RegionalSigned2','pay_SignedGlobal','USD',500,'evt_regional_capture_2',repeat('b',64))
    <> 'recorded' then raise exception 'Valid USD capture was not recorded'; end if;
  if public.post_verified_regional_prepaid_capture('12425c05-6d6b-443a-ba44-4482b4c55e05',global,
    'order_RegionalSigned2','pay_SignedGlobal','credit-recharge-usd-v1','USD',500)
    <> 'posted' then raise exception 'Capture receipt was not usable by the guarded posting RPC'; end if;
end;
$capture$;
reset role;

do $adjustment_privileges$
begin
  if has_function_privilege('anon','public.record_signed_regional_prepaid_adjustment(text,text,text,text,bigint,text,text,text,bigint,text)','execute')
    or has_function_privilege('authenticated','public.record_signed_regional_prepaid_adjustment(text,text,text,text,bigint,text,text,text,bigint,text)','execute')
  then raise exception 'Regional signed adjustment ingestion leaked to a browser role'; end if;
end;
$adjustment_privileges$;

set role service_role;
do $signed_adjustments$
declare
  india constant text := 'qa-regional-contract-india';
  global constant text := 'qa-regional-contract-global';
  digest constant text := repeat('c',64);
begin
  if public.record_signed_regional_prepaid_adjustment(global,'order_RegionalSigned1','pay_SignedIndia','INR',11800,
      'evt_signed_adjustment','refund.created','rfnd_Signed',100,digest) <> 'unmatched'
  then raise exception 'A signed refund crossed workspaces'; end if;
  if public.record_signed_regional_prepaid_adjustment(india,'order_RegionalSigned1','pay_SignedIndia','USD',11800,
      'evt_signed_adjustment','refund.created','rfnd_Signed',100,digest) <> 'adjustment_mismatch'
    or public.record_signed_regional_prepaid_adjustment(india,'order_RegionalSigned1','pay_SignedIndia','INR',11800,
      'evt_signed_adjustment','refund.created','rfnd_Signed',11801,digest) <> 'adjustment_mismatch'
  then raise exception 'A signed refund accepted mismatched financial evidence'; end if;
  if public.record_signed_regional_prepaid_adjustment(india,'order_RegionalSigned1','pay_SignedIndia','INR',11800,
      'evt_signed_adjustment','refund.created','rfnd_Signed',100,digest) <> 'recorded'
  then raise exception 'Signed refund was not recorded'; end if;
  if public.record_signed_regional_prepaid_adjustment(india,'order_RegionalSigned1','pay_SignedIndia','INR',11800,
      'evt_adjustment_other_header','refund.created','rfnd_Signed',100,digest) <> 'already_recorded'
  then raise exception 'Signed refund was duplicated by a different transport ID'; end if;
  if public.record_signed_regional_prepaid_adjustment(global,'order_RegionalSigned2','pay_SignedGlobal','USD',500,
      'evt_signed_adjustment','payment.dispute.lost','disp_Signed',500,repeat('d',64)) <> 'adjustment_conflict'
  then raise exception 'An event ID was reused across orders'; end if;
  if public.record_signed_regional_prepaid_adjustment(global,'order_RegionalSigned2','pay_SignedGlobal','USD',500,
      'evt_signed_dispute','payment.dispute.lost','disp_Signed',500,repeat('d',64)) <> 'recorded'
  then raise exception 'Signed dispute after posting was not recorded'; end if;
  if public.post_verified_regional_prepaid_capture('12425c05-6d6b-443a-ba44-4482b4c55e04',india,
      'order_RegionalSigned1','pay_SignedIndia','credit-recharge-inr-v2','INR',11800) <> 'adjustment_review_required'
    or public.post_verified_regional_prepaid_capture('12425c05-6d6b-443a-ba44-4482b4c55e05',global,
      'order_RegionalSigned2','pay_SignedGlobal','credit-recharge-usd-v1','USD',500) <> 'adjustment_review_required'
  then raise exception 'Signed adjustments did not fence posting or replay'; end if;
end;
$signed_adjustments$;
reset role;
