-- Continue the native signed regional grace fixture with one real sealed
-- admission and a synthetic Groq provider receipt.
do $regional_settlement$
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalAdmissionNative';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  reservation constant uuid := 'beef0000-0000-4000-8000-000000000001';
  first_lot constant uuid := 'aaaa0000-0000-4000-8000-000000000041';
  second_lot constant uuid := 'beef0000-0000-4000-8000-000000000033';
  capture_epoch constant bigint := floor(extract(epoch from clock_timestamp()))-30;
  inbox_id bigint;
  attempt uuid;
  outcome text;
begin
  if has_function_privilege('anon','teviq_billing_private.settle_regional_groq_usage(text,uuid,uuid)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.settle_regional_groq_usage(text,uuid,uuid)','execute')
    or has_function_privilege('service_role','teviq_billing_private.settle_regional_groq_usage(text,uuid,uuid)','execute')
  then raise exception 'Regional settlement became directly app-callable'; end if;

  -- A small synthetic lot crosses an allocation boundary inside the verified
  -- daily limit. It does not represent a published recharge package.
  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  ) values(first_lot,brand,'order_SettlementFirst','credit-recharge-usd-v1','USD',4000,2,0,2,'fixture');
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (first_lot,actor,'grace',to_timestamp(capture_epoch-10),to_timestamp(capture_epoch+10));
  if public.record_verified_regional_prepaid_capture(brand,'order_SettlementFirst','pay_SettlementFirst','USD',2,
    'evt_SettlementFirst',repeat('e',64),capture_epoch,capture_epoch+1) is distinct from 'recorded'
    or public.post_verified_regional_prepaid_capture(first_lot,brand,'order_SettlementFirst','pay_SettlementFirst',
      'credit-recharge-usd-v1','USD',2) is distinct from 'posted'
  then raise exception 'The first settlement lot could not post'; end if;

  select id into strict inbox_id from public.channel_message_inbox
    where brand_id=brand and worker_id=worker and reply_operation_id=operation;
  outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(reservation,brand,'USD','whatsapp','fixture',
    7000,20000,inbox_id,worker,operation);
  if outcome is distinct from 'reserved'
    or (select count(*) from teviq_billing_private.regional_prepaid_allocations where reservation_id=reservation)<>2
  then raise exception 'The fixture did not create a complete two-lot admission: %',outcome; end if;
  attempt := (teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'dispatchId')::uuid;
  if attempt is null then raise exception 'The fixture did not claim the existing admitted dispatch'; end if;

  if teviq_billing_private.settle_regional_groq_usage('foreign',reservation,attempt) is distinct from 'settlement_unavailable'
    or teviq_billing_private.settle_regional_groq_usage(brand,reservation,gen_random_uuid()) is distinct from 'settlement_unavailable'
    or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'recovery_required'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_settlementUnknown',null,502,null,null,null,null,null) is distinct from 'recovery_required'
    or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'recovery_required'
    or exists (select from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=reservation and finalized_at is not null)
  then raise exception 'A missing or unknown receipt could settle the hold'; end if;

  begin
    if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_settlementOver','chatcmpl-settlementOver',200,5000,2001,7001,null,null) is distinct from 'over_ceiling'
      or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'over_ceiling'
    then raise exception 'Over-ceiling evidence was not retained for review'; end if;
    if (select status from public.ai_usage_events where id=reservation) is distinct from 'reserved'
      or exists (select from teviq_billing_private.regional_prepaid_allocations
        where reservation_id=reservation and finalized_at is not null)
    then raise exception 'Over-ceiling evidence moved the held balance'; end if;
    raise exception using errcode='RGS01',message='restore_fixture';
  exception when sqlstate 'RGS01' then null;
  end;

  begin
    if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_settlementZero','chatcmpl-settlementZero',200,0,0,0,null,null) is distinct from 'recorded'
      or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'settled'
    then raise exception 'A verified healthy zero did not release its holds'; end if;
    if (select total_tokens from public.ai_usage_events where id=reservation) is distinct from 0
      or (select count(*) from teviq_billing_private.regional_prepaid_allocations
        where reservation_id=reservation and actual_tokens=0 and finalized_at is not null)<>2
    then raise exception 'Verified zero did not complete both allocations and usage'; end if;
    raise exception using errcode='RGS01',message='restore_fixture';
  exception when sqlstate 'RGS01' then null;
  end;

  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
    'req_settlementExact','chatcmpl-settlementExact',200,4000,1000,5000,'fixture',0) is distinct from 'recorded'
  then raise exception 'The exact provider receipt could not be recorded'; end if;

  begin
    if public.record_signed_regional_prepaid_adjustment(brand,'order_AdmissionNative','pay_AdmissionNativeTopup',
      'USD',500,'evt_SettlementAdjustment','refund.processed','rfnd_SettlementAdjustment',1,repeat('f',64)) is distinct from 'recorded'
      or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'lot_review_required'
    then raise exception 'Adjusted second lot did not fence the entire settlement'; end if;
    if (select status from public.ai_usage_events where id=reservation) is distinct from 'reserved'
      or exists (select from teviq_billing_private.regional_prepaid_allocations
        where reservation_id=reservation and finalized_at is not null)
    then raise exception 'An adjusted later lot allowed a partial settlement of an earlier lot'; end if;
    raise exception using errcode='RGS01',message='restore_fixture';
  exception when sqlstate 'RGS01' then null;
  end;

  begin
    update teviq_billing_private.groq_receipt_identities set completion_id='chatcmpl-settlementConflict'
      where reservation_id=reservation;
    if teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'settlement_conflict'
      or exists (select from teviq_billing_private.regional_prepaid_allocations
        where reservation_id=reservation and finalized_at is not null)
    then raise exception 'A conflicting global identity settled any part of a hold'; end if;
    raise exception using errcode='RGS01',message='restore_fixture';
  exception when sqlstate 'RGS01' then null;
  end;

  -- Loss of present-day execution authority must not lose a known outcome.
  delete from public.channel_message_inbox where id=inbox_id;
  update public.brands set is_active=false where id=brand;
  update public.ai_usage_events set status='unknown',total_tokens=reserved_tokens where id=reservation;
  outcome := teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt);
  if outcome is distinct from 'settled'
    or (select (prompt_tokens,completion_tokens,total_tokens,status) from public.ai_usage_events where id=reservation)
      is distinct from (4000,1000,5000,'completed'::text)
    or (select actual_tokens from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=reservation and order_id=first_lot) is distinct from 4000::bigint
    or (select actual_tokens from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=reservation and order_id=second_lot) is distinct from 1000::bigint
    or (select count(distinct outcome_evidence_sha256) from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=reservation)<>1
    or exists (select from public.ai_wallet_reservations where id=reservation)
  then raise exception 'Definitive usage did not complete both lots and daily usage atomically: %',outcome; end if;

  if public.record_signed_regional_prepaid_adjustment(brand,'order_AdmissionNative','pay_AdmissionNativeTopup',
    'USD',500,'evt_SettlementLateAdjustment','refund.processed','rfnd_SettlementLateAdjustment',1,repeat('f',64)) is distinct from 'recorded'
    or teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'already_settled'
    or (select sum(actual_tokens) from teviq_billing_private.regional_prepaid_allocations where reservation_id=reservation)
      is distinct from 5000::numeric
  then raise exception 'Exact settled replay or new adjustment changed financial facts'; end if;
end;
$regional_settlement$;
