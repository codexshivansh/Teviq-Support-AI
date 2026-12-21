-- Uses the existing USD reservation in a rollback-only fixture.
do $owner_consent$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  review constant uuid := 'bc01c27f-6818-4fce-90e0-8871eb71cbae';
  next_review constant uuid := 'bc01c27f-6818-4fce-90e0-8871eb71cbaf';
  proposed jsonb;
  altered jsonb;
begin
  if has_function_privilege('authenticated','public.read_reviewed_regional_mandate_consent(text,text)','execute')
    or has_function_privilege('anon','public.accept_reviewed_regional_mandate_consent(text,text,jsonb)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_mandate_consent_reviews','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_mandate_owner_consents','select,insert,update,delete')
  then raise exception 'Untrusted roles can read or alter private consent and review evidence'; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '30 minutes' where provider_plan_id='plan_QaRegionalGlobal';
  if public.read_reviewed_regional_mandate_consent(brand,actor) is not null
    or public.accept_reviewed_regional_mandate_consent(brand,actor,'{}') is distinct from 'consent_unavailable'
  then raise exception 'A reservation without reviewed tax and authorization terms exposed consent'; end if;

  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    review,'a49c516f-f5ad-4126-8649-63f883716a02','BR',pg_temp.regional_contract_fixture('international'),
    100,50,'fixture-reviewed-tax','fixture-reviewed-authorization',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '1 hour',null
  );
  update public.billing_verified_businesses
    set trial_consumed_at=clock_timestamp(),trial_subscription_id='bc01c27f-6818-4fce-90e0-8871eb71cbaa'
    where id='d428e5ac-7073-4fc8-adb3-f9428bc624a1';
  if public.read_reviewed_regional_mandate_consent(brand,actor) is not null
  then raise exception 'A previously consumed business trial exposed new consent'; end if;
  -- Continue with an eligible business inside the same rollback fixture.
  update public.billing_verified_businesses set trial_consumed_at=null,trial_subscription_id=null
    where id='d428e5ac-7073-4fc8-adb3-f9428bc624a1';
  proposed := public.read_reviewed_regional_mandate_consent(brand,actor);
  if proposed->>'countryCode' is distinct from 'BR'
    or proposed->>'countryPolicyVersion' is distinct from 'qa-regional-contract-v1'
    or proposed->>'priceVersion' is distinct from 'credit-subscription-usd-v1'
    or proposed->>'currency' is distinct from 'USD' or proposed->>'netMinor' is distinct from '1999'
    or proposed->>'taxMinor' is distinct from '100' or proposed->>'totalMinor' is distinct from '2099'
    or proposed->>'authorizationMinor' is distinct from '50'
    or proposed->>'authorizationWindowHours' is distinct from '6'
    or proposed->>'trialHoursFromVerifiedAuthorization' is distinct from '72'
    or proposed->>'firstDebitHoursFromSetup' is distinct from '78'
    or proposed ?| array['providerPlanId','providerSubscriptionId','taxReviewReference','setupAt','firstDebitAt']
    or (proposed->>'validUntil')::timestamptz is distinct from (select expires_at
      from teviq_billing_private.regional_credit_test_plan_attestations where provider_plan_id='plan_QaRegionalGlobal')
  then raise exception 'Reviewed original-currency terms, timing or deadline changed'; end if;

  if public.read_reviewed_regional_mandate_consent(brand,'user_FormerRegionalOwner') is not null
    or public.accept_reviewed_regional_mandate_consent(brand,'user_FormerRegionalOwner',proposed) is distinct from 'consent_unavailable'
    or public.accept_reviewed_regional_mandate_consent('qa-regional-contract-india',actor,proposed) is distinct from 'consent_unavailable'
  then raise exception 'Consent crossed the current owner or workspace boundary'; end if;
  foreach altered in array array[
    '{"countryCode":"IN"}'::jsonb,'{"currency":"INR"}','{"taxMinor":0}','{"netMinor":1}',
    '{"authorizationMinor":0}','{"firstDebitHoursFromSetup":72}','{"validUntil":"2099-12-21T17:00:00Z"}',
    '{"providerSubscriptionId":"sub_Injected"}'
  ] loop
    if public.accept_reviewed_regional_mandate_consent(brand,actor,proposed||altered) is distinct from 'consent_mismatch'
    then raise exception 'An altered consent was accepted: %', altered; end if;
  end loop;
  if public.accept_reviewed_regional_mandate_consent(brand,actor,proposed) is distinct from 'accepted'
    or public.accept_reviewed_regional_mandate_consent(brand,actor,proposed) is distinct from 'already_accepted'
  then raise exception 'Exact owner consent or replay failed'; end if;
  if not exists (select from teviq_billing_private.regional_mandate_owner_consents
    where review_id=review and owner_id=actor and accepted_terms=proposed and tax_review_reference='fixture-reviewed-tax'
      and contract_request_id='a49c516f-f5ad-4126-8649-63f883716a02'
      and accepted_contract_terms=pg_temp.regional_contract_fixture('international'))
    or exists (select from public.billing_verified_businesses
      where id='d428e5ac-7073-4fc8-adb3-f9428bc624a1' and (trial_consumed_at is not null or trial_subscription_id is not null))
    or exists (select from teviq_billing_private.regional_paid_mandates where brand_id=brand)
    or exists (select from public.billing_subscriptions where brand_id=brand)
    or exists (select from public.ai_trial_limits where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
  then raise exception 'Consent changed trial, billing or entitlement state'; end if;

  update teviq_billing_private.regional_mandate_consent_reviews set withdrawn_at=clock_timestamp() where id=review;
  if public.read_reviewed_regional_mandate_consent(brand,actor) is not null
    or public.accept_reviewed_regional_mandate_consent(brand,actor,proposed) is distinct from 'consent_unavailable'
  then raise exception 'Withdrawal remained actionable'; end if;
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    next_review,'a49c516f-f5ad-4126-8649-63f883716a02','BR',pg_temp.regional_contract_fixture('international'),
    200,50,'fixture-revised-tax','fixture-reviewed-authorization',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '1 hour',null
  );
  if public.read_reviewed_regional_mandate_consent(brand,actor)->>'taxMinor' is distinct from '200'
    or public.accept_reviewed_regional_mandate_consent(brand,actor,proposed) is distinct from 'consent_mismatch'
    or (select accepted_terms from teviq_billing_private.regional_mandate_owner_consents where review_id=review)
      is distinct from proposed
  then raise exception 'Supersession reused the old consent or updated its history'; end if;

  update teviq_billing_private.regional_mandate_consent_reviews set country_code='IN' where id=next_review;
  if public.read_reviewed_regional_mandate_consent(brand,actor) is not null
  then raise exception 'Tax reviewed for a different country was accepted'; end if;
  update teviq_billing_private.regional_mandate_consent_reviews set country_code='BR' where id=next_review;
  update public.client_workspace_owners set owner_user_id='user_RegionalSuccessor' where brand_id=brand;
  if public.read_reviewed_regional_mandate_consent(brand,actor) is not null
    or public.read_reviewed_regional_mandate_consent(brand,'user_RegionalSuccessor') is not null
  then raise exception 'A transferred workspace could use the former owner contract'; end if;
end;
$owner_consent$;
