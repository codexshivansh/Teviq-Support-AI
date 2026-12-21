-- Run with the reviewed contract fixture in a rollback-only savepoint.
do $second_workspace$
declare
  duplicate_brand constant text := 'qa-regional-contract-duplicate-setup';
  duplicate_owner constant text := 'user_RegionalDuplicateSetup';
  business constant uuid := 'd428e5ac-7073-4fc8-adb3-f9428bc624a1';
begin
  insert into public.brands(id,brand_name,brand_category,support_language)
    values (duplicate_brand,'Regional setup fixture','Software','English');
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
    values (duplicate_owner,duplicate_brand,duplicate_owner);
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values (duplicate_brand,business);
  if teviq_billing_private.bind_reviewed_workspace_billing_country(duplicate_brand,business,duplicate_owner,
      'user_RegionalContractVerifier','BR','qa-regional-contract-v1','fixture-duplicate-setup') is distinct from 'bound'
  then raise exception 'The second workspace fixture could not bind its billing country'; end if;
end;
$second_workspace$;

do $setup_claim$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  review constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa1';
  scope constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa2';
  request constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa3';
  other_request constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa4';
  duplicate_brand constant text := 'qa-regional-contract-duplicate-setup';
  duplicate_owner constant text := 'user_RegionalDuplicateSetup';
  duplicate_contract constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa7';
  other_review constant uuid := '02f97f43-09b9-48f4-951c-2b00206c7aa5';
  business constant uuid := 'd428e5ac-7073-4fc8-adb3-f9428bc624a1';
  terms jsonb;
  original jsonb;
  retry jsonb;
  scope_expiry timestamptz := clock_timestamp()+interval '20 minutes';
  consent_at timestamptz;
begin
  if has_function_privilege('authenticated','public.claim_reviewed_regional_mandate_setup(text,text,uuid,uuid,text,text)','execute')
    or has_function_privilege('anon','public.claim_reviewed_regional_mandate_setup(text,text,uuid,uuid,text,text)','execute')
    or not has_function_privilege('service_role','public.claim_reviewed_regional_mandate_setup(text,text,uuid,uuid,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_mandate_test_setup_reviews','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_mandate_setup_claims','select,insert,update,delete')
  then raise exception 'Regional setup approval or claim escaped the trusted boundary'; end if;

  update public.billing_verified_businesses set trial_subscription_id=null,trial_consumed_at=null where id=business;
  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '30 minutes' where provider_plan_id='plan_QaRegionalGlobal';
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    review,'a49c516f-f5ad-4126-8649-63f883716a02','BR',pg_temp.regional_contract_fixture('international'),
    100,50,'fixture-tax-setup','fixture-authorization-setup',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '1 hour',null
  );
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_required'
  then raise exception 'A terms review without saved owner acceptance admitted setup'; end if;
  terms := public.read_reviewed_regional_mandate_consent(brand,actor);
  if public.accept_reviewed_regional_mandate_consent(brand,actor,terms) is distinct from 'accepted'
  then raise exception 'Fixture consent failed'; end if;
  select accepted_at into consent_at from teviq_billing_private.regional_mandate_owner_consents where review_id=review;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'provider_review_required'
  then raise exception 'A plan attestation alone admitted setup on an unapproved merchant'; end if;

  insert into teviq_billing_private.regional_mandate_test_setup_reviews values (
    scope,review,'plan_QaRegionalGlobal','acc_Fixture','rzp_test_Fixture','fixture-tested-merchant',
    clock_timestamp()-interval '1 minute',scope_expiry,null
  );
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_live_Fixture')->>'status'
      is distinct from 'setup_unavailable'
    or public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Other','rzp_test_Fixture')->>'status'
      is distinct from 'provider_review_required'
    or public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Other')->>'status'
      is distinct from 'provider_review_required'
    or public.claim_reviewed_regional_mandate_setup(brand,'user_FormerOwner',request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_unavailable'
  then raise exception 'Wrong credentials or former workspace owner reached setup'; end if;

  original := public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture');
  retry := public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture');
  if original->>'status' is distinct from 'claimed' or retry->>'status' is distinct from 'recover_only'
    or retry->'setup' is distinct from original->'setup'
    or original#>>'{setup,requestId}' is distinct from request::text
    or (original#>>'{setup,firstDebitAt}')::timestamptz-(original#>>'{setup,setupAt}')::timestamptz
      is distinct from interval '78 hours'
    or (original#>>'{setup,authorizationBefore}')::timestamptz-(original#>>'{setup,setupAt}')::timestamptz
      is distinct from interval '6 hours'
    or (original#>>'{setup,dispatchBefore}')::timestamptz is distinct from scope_expiry
    or original#>'{setup,evidence,consentTerms}' is distinct from terms
    or original#>'{setup,evidence,contractTerms}' is distinct from pg_temp.regional_contract_fixture('international')
    or (original#>>'{setup,evidence,consentedAt}')::timestamptz is distinct from consent_at
    or original#>>'{setup,evidence,providerScopeReference}' is distinct from 'fixture-tested-merchant'
  then raise exception 'The setup claim was not frozen or replay-safe'; end if;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,other_request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'earlier_setup_unresolved'
  then raise exception 'A new request bypassed the unresolved setup claim'; end if;
  if (select count(*) from teviq_billing_private.regional_mandate_setup_claims where brand_id=brand)<>1
    or exists (select from public.billing_verified_businesses
      where id=business and (trial_subscription_id is not null or trial_consumed_at is not null))
    or exists (select from teviq_billing_private.regional_paid_mandates where brand_id=brand)
    or exists (select from public.billing_subscriptions where brand_id=brand)
    or exists (select from public.ai_trial_limits where brand_id=brand)
    or exists (select from public.ai_usage_cycles where brand_id=brand)
  then raise exception 'Setup claim created provider, trial or funding state'; end if;

  if public.reserve_reviewed_regional_credit_contract(duplicate_brand,duplicate_owner,duplicate_contract,
      pg_temp.regional_contract_fixture('international')) is distinct from 'reserved'
  then raise exception 'The second workspace fixture could not reserve a contract'; end if;
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    other_review,duplicate_contract,'BR',pg_temp.regional_contract_fixture('international'),
    200,50,'fixture-tax-setup-duplicate','fixture-authorization-setup-duplicate',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '1 hour',null
  );
  insert into teviq_billing_private.regional_mandate_test_setup_reviews values (
    '02f97f43-09b9-48f4-951c-2b00206c7aa6',other_review,'plan_QaRegionalGlobal','acc_Fixture','rzp_test_Fixture',
    'fixture-tested-merchant-duplicate',clock_timestamp()-interval '1 minute',scope_expiry,null
  );
  if public.accept_reviewed_regional_mandate_consent(duplicate_brand,duplicate_owner,
      public.read_reviewed_regional_mandate_consent(duplicate_brand,duplicate_owner)) is distinct from 'accepted'
  then raise exception 'The second workspace fixture could not record consent'; end if;
  if public.claim_reviewed_regional_mandate_setup(duplicate_brand,duplicate_owner,
      other_request,other_review,'acc_Fixture','rzp_test_Fixture')->>'status' is distinct from 'earlier_setup_unresolved'
  then raise exception 'A second workspace bypassed the same verified business dispatch fence'; end if;

  update teviq_billing_private.regional_mandate_consent_reviews set withdrawn_at=clock_timestamp() where id=review;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_unavailable'
  then raise exception 'A withdrawn consent review retained setup authority'; end if;
  update teviq_billing_private.regional_mandate_consent_reviews set withdrawn_at=null where id=review;
  update teviq_billing_private.regional_mandate_test_setup_reviews set expires_at=clock_timestamp() where id=scope;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'setup_unavailable'
  then raise exception 'An expired provider review retained setup authority'; end if;
  update teviq_billing_private.regional_mandate_test_setup_reviews set expires_at=scope_expiry where id=scope;
  update teviq_billing_private.regional_mandate_test_setup_reviews set evidence_reference='replacement-evidence' where id=scope;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'earlier_setup_unresolved'
  then raise exception 'Changed approval was treated as exact recovery'; end if;
  update teviq_billing_private.regional_mandate_test_setup_reviews
    set evidence_reference='fixture-tested-merchant',withdrawn_at=clock_timestamp() where id=scope;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'provider_review_required'
  then raise exception 'Withdrawn approval was treated as exact recovery'; end if;
  update teviq_billing_private.regional_mandate_test_setup_reviews set withdrawn_at=null where id=scope;
  update public.billing_verified_businesses set trial_subscription_id=request,trial_consumed_at=clock_timestamp() where id=business;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_unavailable'
  then raise exception 'Consumed trial was eligible for recovery'; end if;
  update public.billing_verified_businesses set trial_subscription_id=null,trial_consumed_at=null where id=business;
  update public.client_workspace_owners set owner_user_id='user_RegionalSuccessor' where brand_id=brand;
  if public.claim_reviewed_regional_mandate_setup(brand,actor,request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_unavailable'
    or public.claim_reviewed_regional_mandate_setup(brand,'user_RegionalSuccessor',request,review,'acc_Fixture','rzp_test_Fixture')->>'status'
      is distinct from 'consent_unavailable'
  then raise exception 'Owner transfer inherited or retained setup authority'; end if;
end;
$setup_claim$;
