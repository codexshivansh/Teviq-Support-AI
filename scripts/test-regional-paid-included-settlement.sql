-- Restore an active paid interval on the existing signed synthetic cycle.
update teviq_billing_private.regional_paid_cycles
set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';

-- Continue the native active-paid fixture. No provider is contacted.
do $included_settlement$
declare
  brand constant text := 'regional-admission-native';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  reservation constant uuid := 'beef0000-0000-4000-8000-000000000081';
  inbox_id bigint;
  payment text;
  attempt uuid;
  claimed jsonb;
  before_tokens bigint;
begin
  select id into strict inbox_id from public.channel_message_inbox
    where brand_id=brand and worker_id=worker and reply_operation_id=operation;
  select payment_id into strict payment from teviq_billing_private.regional_paid_cycles
    where brand_id=brand and period_start<statement_timestamp() and period_end>statement_timestamp();
  before_tokens := teviq_billing_private.sum_regional_paid_included_commitments(payment);
  if has_function_privilege('service_role','teviq_billing_private.settle_regional_paid_included_usage(text,uuid,uuid)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_paid_included_settlements','select,insert,update,delete')
  then raise exception 'Included settlement became directly app-callable'; end if;

  if teviq_billing_private.admit_regional_meta_paid_included(reservation,brand,'USD','whatsapp','fixture',
      7000,20000,inbox_id,worker,operation) is distinct from 'reserved'
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens+7000
  then raise exception 'The exact paid request did not hold all of its maximum from the included cycle'; end if;
  claimed := teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker);
  attempt := (claimed->>'dispatchId')::uuid;
  if claimed->>'status' is distinct from 'claimed' or attempt is null
    or teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)
      is distinct from '{"status":"recover_only"}'::jsonb
  then raise exception 'Included dispatch was unavailable or reusable after the initial claim: %',claimed; end if;
  if teviq_billing_private.settle_regional_groq_usage(brand,reservation,attempt) is distinct from 'settlement_unavailable'
    or teviq_billing_private.settle_regional_paid_included_usage('foreign',reservation,attempt) is distinct from 'settlement_unavailable'
    or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,gen_random_uuid()) is distinct from 'settlement_unavailable'
    or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,attempt) is distinct from 'recovery_required'
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens+7000
  then raise exception 'A different attempt, a grace settlement or a missing receipt released included capacity'; end if;

  begin
    if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_fixtureIncludedOver','chatcmpl-fixtureIncludedOver',200,7000,1,7001,null,null) is distinct from 'over_ceiling'
      or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,attempt) is distinct from 'over_ceiling'
      or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens+7000
    then raise exception 'Over-ceiling evidence changed included capacity'; end if;
    raise exception using errcode='TRP03',message='roll back synthetic over-ceiling evidence';
  exception when sqlstate 'TRP03' then null;
  end;

  begin
    if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_fixtureIncludedZero','chatcmpl-fixtureIncludedZero',200,0,0,0,null,null) is distinct from 'recorded'
      or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,attempt) is distinct from 'settled'
      or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens
    then raise exception 'Verified healthy zero did not release the full included hold'; end if;
    raise exception using errcode='TRP03',message='roll back synthetic zero-usage evidence';
  exception when sqlstate 'TRP03' then null;
  end;

  delete from public.channel_message_inbox where id=inbox_id;
  update public.brands set is_active=false where id=brand;
  update public.ai_usage_events set status='unknown',total_tokens=reserved_tokens,completed_at=clock_timestamp() where id=reservation;
  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_fixtureIncludedActual','chatcmpl-fixtureIncludedActual',200,500,123,623,null,null) is distinct from 'recorded'
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens+7000
    or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,attempt) is distinct from 'settled'
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>before_tokens+623
    or teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,attempt) is distinct from 'already_settled'
    or (select total_tokens from public.ai_usage_events where id=reservation) is distinct from 623
    or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=reservation)
    or exists (select from public.ai_wallet_reservations where id=reservation)
  then raise exception 'Late settlement did not record and hold only actual included usage in the original cycle'; end if;
end;
$included_settlement$;
