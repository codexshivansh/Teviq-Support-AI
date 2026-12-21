-- The isolated fixture supplies an exact reviewed signed native workspace.
update teviq_billing_private.regional_paid_cycles
  set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';

do $mixed_meta_runtime$
<<mixed_runtime>>
declare
  brand constant text := 'regional-admission-native';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  historic constant uuid := 'beef0000-0000-4000-8000-000000000079';
  payment constant text := 'pay_AdmissionNative';
  reply constant text := 'Your verified mixed funding answer.';
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  rate constant integer := case when currency='INR' then 20000 else 399 end;
  usage_price constant text := case when currency='INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  historical_time constant timestamptz := clock_timestamp()-interval '1 day';
  inbox_id bigint;
  claimed jsonb;
  dispatch uuid;
  result text;
  cycle_spend numeric;
begin
  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(historic,brand,(historical_time at time zone 'Asia/Kolkata')::date-1,'whatsapp','fixture',999900,historical_time);
  insert into teviq_billing_private.regional_funded_admissions(
    reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,
    usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,funding_mode
  ) values(historic,brand,currency,'whatsapp',contract,payment,97900,gen_random_uuid(),usage_price,rate,999900,
    historical_time,historical_time+interval '1 minute','paid_included');

  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','qa-stage-paid-split')
    is distinct from 'assigned'
  then raise exception 'Could not assign the scoped mixed native fixture'; end if;
  select id into strict inbox_id from public.channel_message_inbox
    where brand_id=brand and worker_id=worker and reply_operation_id=operation;

  claimed := public.begin_staged_regional_meta_call(brand,'whatsapp',inbox_id,worker,operation,'fixture',1000,20000);
  dispatch := (claimed->>'dispatchId')::uuid;
  if claimed->>'status' is distinct from 'claimed' or dispatch is null
    or not exists (select from teviq_billing_private.regional_funded_admissions admission
      where admission.reservation_id=operation and admission.funding_mode='paid_included_prepaid'
        and admission.included_hold_tokens=100 and admission.maximum_tokens=1000 and admission.currency=mixed_runtime.currency)
    or (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations where reservation_id=operation)
      is distinct from 900::numeric
  then raise exception 'The enrolled mixed runtime failed to seal and dispatch both original sources: %',claimed; end if;

  result := public.finalize_staged_regional_meta_call(brand,operation,worker,dispatch,'req_runtimeMixed',
    'chatcmpl-runtimeMixed',200,300,50,350,null,null,reply);
  if result is distinct from 'settled' then raise exception 'Mixed runtime settlement failed: %',result; end if;
  result := public.finalize_staged_regional_meta_call(brand,operation,worker,dispatch,'req_runtimeMixed',
    'chatcmpl-runtimeMixed',200,300,50,350,null,null,reply);
  if result is distinct from 'already_settled' then raise exception 'Mixed runtime receipt could not replay: %',result; end if;
  select commitments.cycle_spent into cycle_spend
    from teviq_billing_private.read_regional_prepaid_cap_commitments(brand,currency,payment,null,null) commitments;
  if cycle_spend is distinct from (250::numeric*rate)
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
    or (select total_tokens from public.ai_usage_events where id=operation) is distinct from 350
    or exists (select from public.ai_wallet_reservations where id=operation)
  then raise exception 'Runtime mixed accounting failed to charge actual included and prepaid use'; end if;

  result := public.publish_staged_regional_meta_reply(brand,operation,worker,dispatch,'Different text.');
  if result is distinct from 'reply_conflict' then raise exception 'A modified mixed reply was publishable: %',result; end if;
  result := public.publish_staged_regional_meta_reply(brand,operation,worker,dispatch,reply);
  if result is distinct from 'published' then raise exception 'The exact mixed reply could not publish: %',result; end if;
  claimed := public.claim_staged_regional_meta_send(brand,inbox_id,worker,operation);
  if claimed->>'status' is distinct from 'claimed' or claimed->>'reply' is distinct from reply
    or public.claim_staged_regional_meta_send(brand,inbox_id,worker,operation)->>'status' is distinct from 'send_unavailable'
  then raise exception 'The exact mixed reply could not be authorized once: %',claimed; end if;
end;
$mixed_meta_runtime$;
