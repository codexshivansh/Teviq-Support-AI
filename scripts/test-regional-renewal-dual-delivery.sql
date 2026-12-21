-- Continues the signed regional mandate fixture inside the rollback transaction.
do $regional_renewal_delivery$
declare
  brand constant text := 'qa-regional-contract-global';
  mandate constant text := 'sub_RegionalSignedUSD';
  plan constant text := 'plan_QaRegionalGlobal';
  observed constant timestamptz := date_trunc('second',clock_timestamp())-interval '10 seconds';
  digest constant text := repeat('7',64);
  first_debit timestamptz;
begin
  if has_function_privilege('authenticated','public.read_regional_renewal_delivery(text,text,text,timestamptz,text,text,timestamptz,text)','execute')
    or has_function_privilege('anon','public.read_regional_renewal_delivery(text,text,text,timestamptz,text,text,timestamptz,text)','execute')
  then raise exception 'Regional lifecycle routing is not service-only'; end if;
  select first_debit_at into first_debit from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=mandate;
  if public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.pending','pending',observed,digest)
    is distinct from 'await_regional_receipt'
    or public.read_regional_renewal_delivery(brand,'sub_LegacyHistory',plan,first_debit,'subscription.pending','pending',observed,digest)
    is distinct from 'unmatched'
    or public.read_regional_renewal_delivery('foreign',mandate,plan,first_debit,'subscription.pending','pending',observed,digest)
    is distinct from 'unmatched'
  then raise exception 'Unrecorded regional delivery or unrelated legacy mandate was misrouted'; end if;

  if public.record_regional_renewal_receipt(brand,mandate,plan,first_debit,'subscription.pending','pending',
      observed,'evt_RenewalDual',digest)->>'status' is distinct from 'await_cycle'
  then raise exception 'Regional receipt should persist before provider verification'; end if;
  if public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.pending','pending',observed,digest)
    is distinct from 'regional_receipt_recorded'
    or public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.pending','pending',observed,repeat('8',64))
    is distinct from 'await_regional_receipt'
    or public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.halted','halted',observed,digest)
    is distinct from 'routing_conflict'
    or public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.pending','pending',observed+interval '1 second',digest)
    is distinct from 'routing_conflict'
    or public.read_regional_renewal_delivery(brand,mandate,null,null,null,null,null,null)
    is distinct from 'routing_conflict'
  then raise exception 'Regional lifecycle event was acknowledged without the exact regional receipt'; end if;
  if (select count(*) from teviq_billing_private.regional_renewal_receipts where body_digest=digest)<>1
    or exists (select from teviq_billing_private.regional_renewal_observations where receipt_digest=digest)
  then raise exception 'The legacy lookup wrote lifecycle evidence'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values ('qa-regional-lifecycle-legacy','QA regional lifecycle legacy','test','en',true);
  insert into public.billing_subscriptions
    (id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,currency,
     features,max_calls_per_day,max_tokens_per_day,consent_version)
  values ('12425c05-6d6b-443a-ba44-4482b4c55e96','qa-regional-lifecycle-legacy','user_RegionalLifecycleLegacy',
    'starter-test-v1','plan_QaRegionalLegacy',99900,'INR','["widget"]',30,30000,'regional-lifecycle-fixture');
  insert into public.billing_subscription_attempt_archive
    (subscription_id,attempt_no,provider_subscription_id,trial_ends_at,reason)
  values ('12425c05-6d6b-443a-ba44-4482b4c55e96',991,mandate,observed,'insufficient_trial_time');
  if public.read_regional_renewal_delivery(brand,mandate,plan,first_debit,'subscription.pending','pending',observed,digest)
    is distinct from 'routing_conflict'
  then raise exception 'The regional route acknowledged an ambiguous historical mandate'; end if;
end;
$regional_renewal_delivery$;
