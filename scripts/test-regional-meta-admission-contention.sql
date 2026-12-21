-- Local native fixture. Raw receipts here are synthetic and reach only a
-- disposable database. Both worker claims use the same paid cycle and cap.
do $native_meta_grace$
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalAdmissionNative';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  business constant uuid := 'beef0000-0000-4000-8000-000000000032';
  lot constant uuid := 'beef0000-0000-4000-8000-000000000033';
  paid_until constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 hour';
  paid_start constant timestamptz := paid_until-interval '30 days';
  captured_epoch constant bigint := floor(extract(epoch from clock_timestamp()))-30;
  plan constant text := 'plan_AdmissionNative';
  mandate constant text := 'sub_AdmissionNative';
  currency constant text := coalesce(nullif(current_setting('teviq.fixture_admission_currency',true),''),'USD');
  india constant boolean := currency='INR';
  country constant text := case when india then 'IN' else 'US' end;
  policy constant text := case when india then 'india-billing-country-v1' else 'native-us-v1' end;
  commercial_version constant text := case when india then 'credit-subscription-inr-v2' else 'credit-subscription-usd-v1' end;
  usage_price constant text := case when india then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end;
  net constant integer := case when india then 99900 else 1999 end;
  tax constant integer := case when india then 10000 else 100 end;
  recharge_amount constant bigint := case when india then 10000 else 500 end;
  recharge_tokens constant bigint := case when india then 500000 else 1253133 end;
  per_token constant integer := case when india then 20000 else 399 end;
  evidence_status text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language)
  values(brand,'Regional admission QA','Software','English');
  insert into public.client_workspace_owners (owner_user_id,brand_id,provisioned_by_user_id)
  values(actor,brand,actor);
  insert into public.billing_verified_businesses(id) values(business);
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values(brand,business);
  if not india then
    insert into teviq_billing_private.billing_country_policies(country_code,policy_version,currency,approval_reference,effective_at)
    values(country,policy,currency,'fixture-country',clock_timestamp()-interval '1 day');
  end if;
  insert into teviq_billing_private.workspace_billing_country_bindings(
    brand_id,business_id,workspace_owner_id,country_code,policy_version,currency,
    operator_user_id,review_reference,bound_at
  ) values(brand,business,actor,country,policy,currency,'user_NativeReviewer','fixture-country-review',statement_timestamp());
  insert into teviq_billing_private.regional_credit_test_plan_attestations(
    provider_plan_id,commercial_version,verified_at,evidence_reference,expires_at
  ) values(plan,commercial_version,clock_timestamp(),'fixture-test-plan',clock_timestamp()+interval '1 day');
  insert into teviq_billing_private.regional_credit_contract_reservations(
    brand_id,request_id,workspace_owner_id,business_id,country_code,policy_version,currency,commercial_version,provider_plan_id,terms
  ) values(brand,contract,actor,business,country,policy,currency,commercial_version,plan,
    jsonb_build_object('amountMinor',net,'monthlyCredits',1000,'channels',jsonb_build_array('widget','whatsapp','instagram')));
  insert into teviq_billing_private.regional_paid_mandates(
    provider_subscription_id,brand_id,owner_id,provider_plan_id,commercial_version,currency,
    net_minor,tax_minor,total_minor,setup_at,authorized_at,first_debit_at,review_reference,review_required
  ) values(mandate,brand,actor,plan,commercial_version,currency,net,tax,net+tax,paid_start-interval '78 hours',
    paid_start-interval '77 hours',paid_start,'fixture-mandate',false);
  evidence_status := public.record_regional_subscription_charge_receipt(brand,mandate,plan,
    'pay_AdmissionNative','inv_AdmissionNative',currency,net+tax,'evt_AdmissionNative',repeat('a',64))->>'status';
  if evidence_status is distinct from 'ready'
  then raise exception 'Failed to prepare native paid receipt: %',evidence_status; end if;
  evidence_status := public.record_verified_regional_paid_cycle(brand,mandate,'pay_AdmissionNative','inv_AdmissionNative',
    currency,net+tax,paid_start,paid_until,paid_start,'sha256:'||repeat('a',64));
  if evidence_status is distinct from 'recorded'
  then raise exception 'Failed to prepare native paid cycle: %',evidence_status; end if;
  evidence_status := public.record_regional_renewal_receipt(brand,mandate,plan,paid_start,'subscription.pending','pending',
    paid_until+interval '1 second','evt_AdmissionNativeFailure',repeat('b',64))->>'status';
  if evidence_status is distinct from 'ready'
  then raise exception 'Failed to prepare native renewal receipt: %',evidence_status; end if;
  evidence_status := public.record_verified_regional_renewal_observation(brand,mandate,'pending',paid_until+interval '1 second',
    repeat('b',64),'inv_AdmissionNativeFailure',currency,net+tax,paid_until);
  if evidence_status is distinct from 'recorded'
  then raise exception 'Failed to prepare native renewal observation: %',evidence_status; end if;

  if teviq_billing_private.record_regional_paid_usage_cap_policy(brand,actor,gen_random_uuid(),contract,currency,
    usage_price,7000*per_token,null,'America/Sao_Paulo') is distinct from 'recorded'
  then raise exception 'Failed to prepare native owner cap'; end if;

  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  ) values(lot,brand,'order_AdmissionNative',usage_price,currency,recharge_tokens,recharge_amount,0,recharge_amount,'fixture-lot');
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (lot,actor,'grace',to_timestamp(captured_epoch-10),to_timestamp(captured_epoch+15));
  if public.record_verified_regional_prepaid_capture(brand,'order_AdmissionNative','pay_AdmissionNativeTopup',currency,recharge_amount,
    'evt_AdmissionNativeCapture',repeat('c',64),captured_epoch,captured_epoch+2) is distinct from 'recorded'
    or public.post_verified_regional_prepaid_capture(lot,brand,'order_AdmissionNative','pay_AdmissionNativeTopup',
      usage_price,currency,recharge_amount) is distinct from 'posted'
  then raise exception 'Failed to post native signed prepaid lot'; end if;

  insert into public.whatsapp_connections(phone_number_id,brand_id,is_active,access_token_encrypted)
    values ('NativeAdmissionWA',brand,true,'fixture');
  insert into public.instagram_connections(brand_id,instagram_user_id,status,access_token_encrypted,token_expires_at)
    values (brand,'NativeAdmissionIG','active','fixture',clock_timestamp()+interval '1 hour');
  insert into public.channel_message_inbox(
    brand_id,channel,account_id,message_id,customer_id,message,event_at,status,worker_id,reply_operation_id,lease_until
  ) values (brand,'whatsapp','NativeAdmissionWA','NativeAdmissionMessage1','NativeAdmissionCustomer','fixture',clock_timestamp(),
    'processing','beef0000-0000-4000-8000-000000000011','beef0000-0000-4000-8000-000000000021',clock_timestamp()+interval '10 minutes'),
    (brand,'instagram','NativeAdmissionIG','NativeAdmissionMessage2','NativeAdmissionCustomer','fixture',clock_timestamp(),
    'processing','beef0000-0000-4000-8000-000000000012','beef0000-0000-4000-8000-000000000022',clock_timestamp()+interval '10 minutes');
end;
$native_meta_grace$;
