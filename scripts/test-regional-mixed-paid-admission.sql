-- Synthetic pressure on one reviewed active paid cycle. The fixture chooses
-- INR or USD before creating its signed contract and provider evidence.
update teviq_billing_private.regional_paid_cycles
  set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';

do $mixed_paid_admission$
<<mixed_paid>>
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalAdmissionNative';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  lot constant uuid := 'beef0000-0000-4000-8000-000000000033';
  worker_one constant uuid := 'beef0000-0000-4000-8000-000000000011';
  worker_two constant uuid := 'beef0000-0000-4000-8000-000000000012';
  operation_one constant uuid := 'beef0000-0000-4000-8000-000000000021';
  operation_two constant uuid := 'beef0000-0000-4000-8000-000000000022';
  payment constant text := 'pay_AdmissionNative';
  usage_one constant uuid := 'beef0000-0000-4000-8000-000000000071';
  usage_two constant uuid := 'beef0000-0000-4000-8000-000000000072';
  historic constant uuid := 'beef0000-0000-4000-8000-000000000073';
  prepaid_history constant uuid := 'beef0000-0000-4000-8000-000000000074';
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  rate integer := case when currency='INR' then 20000 else 399 end;
  usage_price text := case when currency='INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  inbox_one bigint;
  inbox_two bigint;
  result text;
  earlier_prepaid integer;
  historical_time timestamptz := clock_timestamp()-interval '1 day';
begin
  select id into strict inbox_one from public.channel_message_inbox where reply_operation_id=operation_one;
  select id into strict inbox_two from public.channel_message_inbox where reply_operation_id=operation_two;
  if has_function_privilege('service_role',
    'teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid)','execute')
  then raise exception 'Mixed regional admission escaped its private boundary'; end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  values(historic,brand,(historical_time at time zone 'Asia/Kolkata')::date,'whatsapp','fixture',999500,historical_time);
  insert into teviq_billing_private.regional_funded_admissions(
    reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,
    usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,funding_mode
  ) values(historic,brand,currency,'whatsapp',contract,payment,97000,gen_random_uuid(),usage_price,rate,999500,
    historical_time,historical_time+interval '1 minute','paid_included');

  result := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
    usage_one,brand,currency,'whatsapp','fixture',400,20000,inbox_one,worker_one,operation_one);
  if result is distinct from 'reserved'
    or (select funding_mode from teviq_billing_private.regional_funded_admissions where reservation_id=usage_one)
      is distinct from 'paid_included'
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>999900
    or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_one)
  then raise exception 'Fully included admission did not remain on its existing rail: %',result; end if;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,gen_random_uuid(),contract,currency,usage_price,
    500::bigint*rate,500::bigint*rate,'America/Sao_Paulo') is distinct from 'recorded'
  then raise exception 'Failed to seal exact mixed spending boundary'; end if;
  result := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
    usage_two,brand,currency,'instagram','fixture',601,20000,inbox_two,worker_two,operation_two);
  if result is distinct from 'daily_spending_cap' or exists (select from public.ai_usage_events where id=usage_two)
  then raise exception 'Mixed admission did not price only the prepaid shortfall: %',result; end if;

  begin
    if teviq_billing_private.record_regional_paid_usage_cap_policy(
      brand,actor,gen_random_uuid(),contract,currency,usage_price,null,null,'America/Sao_Paulo') is distinct from 'recorded'
    then raise exception 'Could not prepare the no-cap short-liquidity fixture'; end if;
    select credit_tokens-200 into strict earlier_prepaid from teviq_billing_private.regional_prepaid_orders where id=lot;
    insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
    values(prepaid_history,brand,(historical_time at time zone 'Asia/Kolkata')::date,'whatsapp','fixture',earlier_prepaid,historical_time);
    insert into teviq_billing_private.regional_funded_admissions(
      reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,signed_renewal_digest,
      inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before
    ) values(prepaid_history,brand,currency,'whatsapp',contract,payment,repeat('b',64),97001,gen_random_uuid(),
      usage_price,rate,earlier_prepaid,historical_time,historical_time+interval '1 minute');
    insert into teviq_billing_private.regional_prepaid_allocations(
      reservation_id,order_id,held_tokens,held_at,actual_tokens,outcome_evidence_sha256,finalized_at
    ) values(prepaid_history,lot,earlier_prepaid,historical_time,earlier_prepaid,repeat('d',64),historical_time);
    result := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
      usage_two,brand,currency,'instagram','fixture',600,20000,inbox_two,worker_two,operation_two);
    if result is distinct from 'insufficient_prepaid_tokens'
      or exists (select from public.ai_usage_events where id=usage_two)
      or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_two)
      or exists (select from teviq_billing_private.regional_funded_admissions where reservation_id=usage_two)
    then raise exception 'Insufficient prepaid left a partial split admission: %',result; end if;
    raise exception using errcode='TMA01',message='restore synthetic principal';
  exception when sqlstate 'TMA01' then null;
  end;

  result := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
    usage_two,brand,currency,'instagram','fixture',600,20000,inbox_two,worker_two,operation_two);
  if result is distinct from 'reserved' or not exists (
    select from teviq_billing_private.regional_funded_admissions admission where admission.reservation_id=usage_two
      and admission.paid_cycle_payment_id=payment and admission.funding_mode='paid_included_prepaid'
      and admission.currency=mixed_paid.currency and admission.rate_subminor_per_token=rate and admission.included_hold_tokens=100
      and admission.maximum_tokens=600 and admission.cap_policy_request_id is not null
  ) or (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_two)
    is distinct from 500::numeric
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
    or exists (select from public.ai_wallet_reservations where id in (usage_one,usage_two))
  then raise exception 'The signed mixed request did not seal exact included and prepaid amounts: %',result; end if;
  result := teviq_billing_private.admit_regional_meta_paid_included_and_prepaid(
    usage_two,brand,currency,'instagram','fixture',600,20000,inbox_two,worker_two,operation_two);
  if result is distinct from 'recover_only'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_two,brand,currency,'instagram','fixture',
      600,20000,inbox_two,worker_two,operation_two) is distinct from 'admission_conflict'
    or teviq_billing_private.claim_regional_groq_dispatch(brand,usage_two,worker_two)->>'status' is distinct from 'dispatch_unavailable'
  then raise exception 'Mixed admission replay or the installed pre-settlement gate failed: %',result; end if;
end;
$mixed_paid_admission$;
