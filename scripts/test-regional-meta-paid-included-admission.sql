-- Reuse the native Meta fixture after moving its signed paid cycle into the
-- current paid window. The verified prepaid lot remains present throughout.
begin;
do $grace_owns_operation$
declare
  brand constant text := 'regional-admission-native';
  usage_id constant uuid := 'beef0000-0000-4000-8000-000000000001';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
begin
  if teviq_billing_private.admit_regional_meta_prepaid_grace(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'reserved'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'recover_only'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'admission_conflict'
  then raise exception 'A grace reservation did not exclusively own its operation'; end if;
end;
$grace_owns_operation$;
rollback;

update teviq_billing_private.regional_paid_cycles
  set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';

do $paid_included$
declare
  brand constant text := 'regional-admission-native';
  payment constant text := 'pay_AdmissionNative';
  usage_id constant uuid := 'beef0000-0000-4000-8000-000000000001';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  lot constant uuid := 'beef0000-0000-4000-8000-000000000033';
  admit constant text :=
    'teviq_billing_private.admit_regional_meta_paid_included(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid)';
  end_at timestamptz;
  legacy_id uuid := gen_random_uuid();
  legacy_cycle uuid := gen_random_uuid();
  scope_name text;
  result text;
begin
  foreach scope_name in array array['anon','authenticated','service_role'] loop
    if has_function_privilege(scope_name,admit,'execute') or has_function_privilege(scope_name,
      'teviq_billing_private.sum_regional_paid_included_commitments(text)','execute')
    then raise exception 'Paid included admission privilege leaked to %',scope_name; end if;
  end loop;

  if teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'INR','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'paid_ineligible'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','widget','fixture',
      7000,20000,1,worker,operation) is distinct from 'invalid_admission'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,gen_random_uuid(),operation) is distinct from 'execution_ineligible'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      30001,40000,1,worker,operation) is distinct from 'brand_limit'
    or teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,6999,1,worker,operation) is distinct from 'global_limit'
    or exists (select from public.ai_usage_events where id=usage_id)
  then raise exception 'Paid included eligibility, scope or no-write denial failed'; end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
  values(legacy_id,brand,(clock_timestamp() at time zone 'Asia/Kolkata')::date,'whatsapp','fixture',1);
  if teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'funding_history_requires_review'
  then raise exception 'Pending unattributed legacy usage did not block admission'; end if;
  delete from public.ai_usage_events where id=legacy_id;

  insert into public.ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
  select legacy_cycle,brand,period_start-interval '1 month',period_start,1
  from teviq_billing_private.regional_paid_cycles where payment_id=payment;
  insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,
    credit_reserved_subpaise,rate_subpaise_per_million,status,actual_tokens,settled_at,purchased_units_reserved,
    chat_operation_id,chat_origin,chat_attempt)
  values (legacy_id,brand,legacy_cycle,'whatsapp','fixture',1,1,0,199000000,'settled',1,clock_timestamp(),0,
    operation,'customer',1);
  if teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'admission_conflict'
  then raise exception 'Legacy attribution under a distinct usage UUID was bypassed'; end if;
  delete from public.ai_wallet_reservations where id=legacy_id;
  delete from public.ai_usage_cycles where id=legacy_cycle;

  begin
    result := teviq_billing_private.admit_regional_meta_paid_included(
      usage_id,brand,'USD','whatsapp','fixture',7001,20000,1,worker,operation
    );
    if result is distinct from 'reserved' or not exists (
      select from teviq_billing_private.regional_funded_admissions
      where reservation_id=usage_id and signed_renewal_digest is null and cap_policy_request_id is null
        and paid_cycle_payment_id=payment and funding_mode='paid_included' and maximum_tokens=7001
    ) or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_id,brand,'USD','whatsapp','fixture',
      7001,20000,1,worker,operation) is distinct from 'admission_conflict'
      or teviq_billing_private.admit_regional_meta_paid_included(gen_random_uuid(),brand,'USD','whatsapp','fixture',
      7001,20000,1,worker,operation) is distinct from 'admission_conflict'
      or teviq_billing_private.claim_regional_groq_dispatch(brand,usage_id,worker)->>'status'
        is distinct from 'dispatch_unavailable'
      or teviq_billing_private.settle_regional_groq_usage(brand,usage_id,gen_random_uuid())
        is distinct from 'settlement_unavailable'
      or teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',usage_id,lot,1)
        is distinct from 'unavailable'
      or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_id)
    then raise exception 'Paid seal permitted extra charging or a second funding owner: %',result; end if;
    raise exception using errcode='TIP01',message='restore_included_admission_fixture';
  exception when sqlstate 'TIP01' then null;
  end;

  select period_end into strict end_at from teviq_billing_private.regional_paid_cycles where payment_id=payment;
  update teviq_billing_private.regional_paid_cycles set period_end=period_end-interval '1 day' where payment_id=payment;
  if teviq_billing_private.admit_regional_meta_paid_included(usage_id,brand,'USD','whatsapp','fixture',
      7000,20000,1,worker,operation) is distinct from 'paid_ineligible'
  then raise exception 'Expired paid period preserved reusable included access'; end if;
  update teviq_billing_private.regional_paid_cycles set period_end=end_at where payment_id=payment;
end;
$paid_included$;

-- Seed aggregate historical pressure directly for the concurrency boundary.
-- The current paid plan's daily maximum makes this boundary hard to reach in a
-- naturally populated test period. Each current candidate is within daily limits.
with history as (
  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  select gen_random_uuid(),'regional-admission-native',(clock_timestamp() at time zone 'Asia/Kolkata')::date-1,
    'whatsapp','fixture',990000,clock_timestamp()-interval '1 day'
  returning id,created_at
)
insert into teviq_billing_private.regional_funded_admissions(reservation_id,brand_id,currency,channel,
  contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,usage_price_version,rate_subminor_per_token,
  maximum_tokens,admitted_at,execution_before,funding_mode)
select id,'regional-admission-native','USD','whatsapp','beef0000-0000-4000-8000-000000000031','pay_AdmissionNative',
  90000,gen_random_uuid(),'credit-recharge-usd-v1',399,990000,created_at,created_at+interval '10 minutes','paid_included'
from history;
