-- Run after the regional contract fixture in a disposable transaction.
do $reviewed_mandate$
declare
  review_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e71';
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  operator_id constant text := 'user_RegionalContractVerifier';
  setup_at constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 hour';
  snapshot jsonb;
begin
  if has_function_privilege('authenticated','public.provision_reviewed_regional_paid_mandate(text,text,uuid,jsonb)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_paid_mandate_reviews','select,insert,update,delete')
  then raise exception 'Regional mandate reviews leaked to an app role'; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '1 hour' where provider_plan_id='plan_QaRegionalGlobal';
  insert into teviq_billing_private.regional_paid_mandate_reviews
    (id,brand_id,owner_id,provider_subscription_id,provider_customer_id,authorization_payment_id,authorization_order_id,
     authorization_minor,currency,tax_minor,setup_at,authorized_at,expires_at,consent_reference,authorization_reference,tax_review_reference)
  values (review_id,brand,actor,'sub_ReviewedRegionalUSD','cust_ReviewedRegionalUSD','pay_ReviewedAuthUSD','order_ReviewedAuthUSD',
    1,'USD',100,setup_at,setup_at+interval '30 minutes',clock_timestamp()+interval '15 minutes',
    'consent-fixture','authorization-fixture','tax-fixture');

  if public.read_reviewed_regional_mandate_setup(brand,actor,review_id)->>'status' is distinct from 'operator_unavailable'
    or public.read_reviewed_regional_mandate_setup('foreign-workspace',operator_id,review_id)->>'status' is distinct from 'review_unavailable'
  then raise exception 'Mandate review scope was bypassed'; end if;
  -- Restore the synthetic business before provisioning; the earlier INR
  -- lifecycle test used the same fixture identity in this rollback session.
  update public.billing_verified_businesses set trial_subscription_id=null,trial_consumed_at=null
    where id=(select business_id from teviq_billing_private.regional_credit_contract_reservations where brand_id=brand);
  snapshot := public.read_reviewed_regional_mandate_setup(brand,operator_id,review_id)->'review';
  if snapshot->>'currency' is distinct from 'USD' or snapshot->>'totalMinor' is distinct from '2099'
    or (snapshot->>'firstDebitAt')::timestamptz is distinct from setup_at+interval '78 hours'
  then raise exception 'Reviewed mandate terms diverged from original contract'; end if;
  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot||'{"totalMinor":1999}')
    is distinct from 'review_mismatch' then raise exception 'Altered approved tax-inclusive total was provisioned'; end if;

  update teviq_billing_private.regional_paid_mandate_reviews set withdrawn_at=clock_timestamp() where id=review_id;
  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'review_unavailable'
  then raise exception 'Withdrawn evidence admitted the mandate'; end if;
  update teviq_billing_private.regional_paid_mandate_reviews set withdrawn_at=null where id=review_id;

  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'provisioned'
  then raise exception 'The exact reviewed mandate did not provision'; end if;
  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'already_provisioned'
  then raise exception 'The exact replay did not retain the original mandate'; end if;
  if not exists (select from teviq_billing_private.regional_paid_mandates
      where reviewed_setup_id=review_id and provisioned_by=operator_id and brand_id=brand and currency='USD' and total_minor=2099)
    or not exists (select from public.billing_verified_businesses
      where id=(snapshot->>'businessId')::uuid and trial_subscription_id=review_id and trial_consumed_at is null)
    or exists (select from teviq_billing_private.regional_paid_cycles where provider_subscription_id='sub_ReviewedRegionalUSD')
    or exists (select from public.ai_trial_limits where brand_id=brand)
  then raise exception 'Provisioning changed entitlements or failed to reserve the verified-business trial'; end if;

  update public.platform_team_members set status='suspended' where user_id=operator_id;
  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'operator_unavailable'
  then raise exception 'Stale operator could provision the mandate'; end if;
end;
$reviewed_mandate$;
