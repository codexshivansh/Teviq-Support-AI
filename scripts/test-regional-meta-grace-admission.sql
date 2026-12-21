-- Exercise admission against signed USD grace, a real processing claim and
-- the private owner cap and prepaid journal migrations inside the rollback.
do $meta_grace_admission$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  mandate constant text := 'sub_RegionalSignedUSD';
  plan constant text := 'plan_QaRegionalGlobal';
  usd_price constant text := 'credit-recharge-usd-v1';
  failure_digest constant text := repeat('9',64);
  worker constant uuid := '87cda4cb-0000-4000-8000-000000000001';
  operation_one constant uuid := '87cda4cb-0000-4000-8000-000000000002';
  operation_two constant uuid := '87cda4cb-0000-4000-8000-000000000003';
  usage_one constant uuid := '87cda4cb-0000-4000-8000-000000000004';
  usage_two constant uuid := '87cda4cb-0000-4000-8000-000000000005';
  lot_one constant uuid := '87cda4cb-0000-4000-8000-000000000006';
  lot_two constant uuid := '87cda4cb-0000-4000-8000-000000000007';
  paid_until constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 hour';
  captured_epoch constant bigint := floor(extract(epoch from clock_timestamp()))-30;
  first_debit timestamptz;
  inbox_one bigint;
  inbox_two bigint;
  outcome text;
begin
  if has_function_privilege('service_role',
    'teviq_billing_private.admit_regional_meta_prepaid_grace(uuid,text,text,text,text,integer,integer,bigint,uuid,uuid)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_funded_admissions','select,insert,update,delete')
  then raise exception 'Dormant regional admission became directly app-callable'; end if;

  select first_debit_at into strict first_debit from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=mandate;
  update teviq_billing_private.regional_paid_cycles set
    period_start=paid_until-interval '30 days',period_end=paid_until,
    provider_paid_at=paid_until-interval '30 days' where payment_id='pay_SignedRegional';
  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,
    'subscription.pending','pending',paid_until+interval '1 second','evt_AdmissionFailure',failure_digest)->>'status'
    is distinct from 'ready'
    or public.record_verified_regional_renewal_observation(brand,mandate,'pending',paid_until+interval '1 second',failure_digest,
      'inv_AdmissionFailure','USD',2099,paid_until) is distinct from 'recorded'
  then raise exception 'The signed regional grace fixture could not establish its failure'; end if;

  insert into public.whatsapp_connections(phone_number_id,brand_id,is_active,access_token_encrypted)
    values ('AdmissionWhatsapp',brand,true,'staged-fixture');
  insert into public.instagram_connections(brand_id,instagram_user_id,status,access_token_encrypted,token_expires_at)
    values (brand,'AdmissionInstagram','active','staged-fixture',clock_timestamp()+interval '1 hour');
  insert into public.channel_message_inbox(
    brand_id,channel,account_id,message_id,customer_id,message,event_at,status,worker_id,reply_operation_id,lease_until
  ) values (brand,'whatsapp','AdmissionWhatsapp','AdmissionMessage1','AdmissionCustomer','fixture',clock_timestamp(),
      'processing',worker,operation_one,clock_timestamp()+interval '10 minutes') returning id into inbox_one;
  insert into public.channel_message_inbox(
    brand_id,channel,account_id,message_id,customer_id,message,event_at,status,worker_id,reply_operation_id,lease_until
  ) values (brand,'instagram','AdmissionInstagram','AdmissionMessage2','AdmissionCustomer','fixture',clock_timestamp(),
      'processing',worker,operation_two,clock_timestamp()+interval '10 minutes') returning id into inbox_two;

  if teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
    30001,20000000,inbox_one,worker,operation_one) is distinct from 'brand_limit'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
      2,1,inbox_one,worker,operation_one) is distinct from 'global_limit'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
      1,20000000,inbox_one,worker,operation_two) is distinct from 'execution_ineligible'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'INR','whatsapp','model-fixture',
      1,20000000,inbox_one,worker,operation_one) is distinct from 'grace_ineligible'
  then raise exception 'Current execution, cap, currency or core safety checks did not deny'; end if;

  insert into public.ai_trial_limits(
    brand_id,enabled,access_mode,starts_at,ends_at,max_calls_per_day,max_tokens_per_day
  ) values (brand,true,'paid',paid_until-interval '30 days',paid_until,1,10);
  if teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
    11,20000000,inbox_one,worker,operation_one) is distinct from 'brand_limit'
  then raise exception 'The stricter paid safety override was ignored'; end if;
  update public.ai_trial_limits set ends_at=paid_until+interval '1 second' where brand_id=brand;
  if teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
    1,20000000,inbox_one,worker,operation_one) is distinct from 'access_disabled'
  then raise exception 'Inconsistent paid safety row granted authority'; end if;
  delete from public.ai_trial_limits where brand_id=brand;


  -- Exclude prior test cases' unrelated credits when measuring these two lots.
  insert into teviq_billing_private.regional_prepaid_adjustments(
    provider_event_id,order_id,provider_payment_id,event_kind
  )
  select 'evt_admission_isolate_'||issued.id,issued.id,credit.provider_payment_id,'refund'
  from teviq_billing_private.regional_prepaid_orders issued
  join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
  where issued.brand_id=brand and issued.currency='USD';

  -- Synthetic small lots exercise whole-request splitting inside the signed
  -- daily ceiling. These rows are fixtures and no checkout package is issued.
  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  ) values (lot_one,brand,'order_Admission1',usd_price,'USD',10000,4,0,4,'fixture'),
    (lot_two,brand,'order_Admission2',usd_price,'USD',10000,4,0,4,'fixture');
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (lot_one,actor,'grace',to_timestamp(captured_epoch-10),to_timestamp(captured_epoch+15)),
    (lot_two,actor,'grace',to_timestamp(captured_epoch-10),to_timestamp(captured_epoch+15));
  insert into teviq_billing_private.regional_prepaid_capture_receipts(
    order_id,provider_payment_id,provider_event_id,webhook_body_digest,provider_payment_created_epoch,provider_event_created_epoch
  ) values (lot_one,'pay_Admission1','evt_Admission1',repeat('a',64),captured_epoch,captured_epoch+2),
    (lot_two,'pay_Admission2','evt_Admission2',repeat('b',64),captured_epoch,captured_epoch+2);
  if public.post_verified_regional_prepaid_capture(lot_one,brand,'order_Admission1','pay_Admission1',usd_price,'USD',4)
      is distinct from 'posted'
    or public.post_verified_regional_prepaid_capture(lot_two,brand,'order_Admission2','pay_Admission2',usd_price,'USD',4)
      is distinct from 'posted'
  then raise exception 'The exact signed prepaid lots could not post'; end if;

  outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
    20001,20000000,inbox_one,worker,operation_one);
  if outcome is distinct from 'insufficient_prepaid_tokens'
    or exists (select from public.ai_usage_events where id=usage_one)
    or exists (select from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_one)
    or exists (select from teviq_billing_private.regional_funded_admissions where reservation_id=usage_one)
  then raise exception 'A short prepaid reservation left a partial allocation: %',outcome; end if;

  begin
    outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
      15000,20000000,inbox_one,worker,operation_one);
    if outcome is distinct from 'reserved'
      or not exists (select from teviq_billing_private.regional_funded_admissions
        where reservation_id=usage_one and cap_policy_request_id is null)
      or exists (select from public.ai_trial_limits where brand_id=brand)
    then raise exception 'Unconfigured optional caps or signed daily defaults granted the wrong authority: %',outcome; end if;
    raise exception using errcode='TMP01',message='restore_no_policy_admission_fixture';
  exception when sqlstate 'TMP01' then null;
  end;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,gen_random_uuid(),contract,'USD',usd_price,
      15000::bigint*399,null,'America/Sao_Paulo') is distinct from 'recorded'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
      15000,20000000,inbox_one,worker,operation_one) is distinct from 'reserved'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
      15000,20000000,inbox_one,worker,operation_one) is distinct from 'recover_only'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(gen_random_uuid(),brand,'USD','whatsapp','model-fixture',
      15000,20000000,inbox_one,worker,operation_one) is distinct from 'admission_conflict'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_two,brand,'USD','instagram','model-fixture',
      1,20000000,inbox_two,worker,operation_two) is distinct from 'daily_spending_cap'
  then raise exception 'Whole funding, original-currency daily cap, cross-channel scope, or replay was lost'; end if;
  if (select count(*) from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_one)<>2
    or (select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations where reservation_id=usage_one)
      is distinct from 15000::numeric
  then raise exception 'A successful request did not hold its complete ceiling across exactly two lots'; end if;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,gen_random_uuid(),contract,'USD',usd_price,
      null,15000::bigint*399,'America/Sao_Paulo') is distinct from 'recorded'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_two,brand,'USD','instagram','model-fixture',
      1,20000000,inbox_two,worker,operation_two) is distinct from 'cycle_spending_cap'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'USD',usage_one,lot_one,50,repeat('c',64))
      is distinct from 'settled'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'USD',usage_one,lot_two,0,repeat('c',64))
      is distinct from 'released'
    or teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,gen_random_uuid(),contract,'USD',usd_price,
      15000::bigint*399,51*399,'America/Sao_Paulo') is distinct from 'recorded'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_two,brand,'USD','instagram','model-fixture',
      2,20000000,inbox_two,worker,operation_two) is distinct from 'cycle_spending_cap'
    or teviq_billing_private.admit_regional_meta_prepaid_grace(usage_two,brand,'USD','instagram','model-fixture',
      1,20000000,inbox_two,worker,operation_two) is distinct from 'reserved'
  then raise exception 'The original-currency cycle cap did not count held and then actual usage exactly'; end if;
  delete from public.channel_message_inbox where id=inbox_one;
  if teviq_billing_private.admit_regional_meta_prepaid_grace(usage_one,brand,'USD','whatsapp','model-fixture',
    15000,20000000,inbox_one,worker,operation_one) is distinct from 'recover_only'
    or not exists (select from teviq_billing_private.regional_funded_admissions
      where reservation_id=usage_one and inbox_id=inbox_one and reply_operation_id=operation_one)
  then raise exception 'Inbox retention removed or reopened the financial identity'; end if;
  if exists (select from public.ai_wallet_reservations where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
    or exists (select from public.ai_trial_limits where brand_id=brand)
    or (select count(*) from teviq_billing_private.regional_funded_admissions where brand_id=brand)<>2
  then raise exception 'Regional admission silently changed legacy or included funding'; end if;
end;
$meta_grace_admission$;
