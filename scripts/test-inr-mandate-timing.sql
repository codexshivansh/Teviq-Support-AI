-- Use a clean INR workspace and the attested plan inside an isolated savepoint.
do $india_timing_workspace$
declare
  brand constant text := 'qa-regional-contract-india-72h';
  actor constant text := 'user_RegionalContractIndia72';
  business constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b02';
  operator_id constant text := 'user_RegionalContractVerifier';
begin
  insert into public.brands(id,brand_name,brand_category,support_language) values (brand,'India 72 QA','Software','English');
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values (actor,brand,actor);
  insert into public.billing_verified_businesses(id) values (business);
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values (brand,business);
  if teviq_billing_private.bind_reviewed_workspace_billing_country(
    brand,business,actor,operator_id,'IN','india-billing-country-v1','india-72h-fixture') is distinct from 'bound'
  then raise exception 'INR fixture country was not bound'; end if;
end;
$india_timing_workspace$;

do $india_timing$
declare
  brand constant text := 'qa-regional-contract-india-72h';
  actor constant text := 'user_RegionalContractIndia72';
  contract_request constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b01';
  old_review constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b04';
  review constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b05';
  scope constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b06';
  setup_request constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b07';
  operator_review constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b08';
  other_request constant uuid := '150fd2e5-b275-469b-9d86-5e52db149b09';
  operator_id constant text := 'user_RegionalContractVerifier';
  account constant text := 'acc_TestIndia72';
  test_key constant text := 'rzp_test_India72';
  subscription constant text := 'sub_India72';
  terms jsonb;
  old_terms jsonb;
  result jsonb;
  setup timestamptz;
  legacy_accept text;
  legacy_claim text;
  provisioned text;
  first_debit timestamptz;
  paid_end timestamptz;
  late_setup timestamptz;
  late_review jsonb;
  activation_floor timestamptz;
  window_fence constant boolean := to_regprocedure('teviq_billing_private.fence_inr_funded_trial_activation_window()') is not null;
  carry_fixture constant boolean := to_regprocedure('pg_temp.seed_regional_trial_carry_fixture(text,text,timestamptz)') is not null;
  signed_digest constant text := case when window_fence then repeat('e1',32)
    when carry_fixture then repeat('e0',32) else repeat('a',64) end;
begin
  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '12 hours' where provider_plan_id='plan_QaRegionalIndia';
  legacy_claim := public.reserve_reviewed_regional_credit_contract(brand,actor,contract_request,pg_temp.regional_contract_fixture('india'));
  if legacy_claim is distinct from 'reserved' then raise exception 'INR fixture contract was not reserved: %',legacy_claim; end if;
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    old_review,contract_request,'IN',pg_temp.regional_contract_fixture('india'),0,50,
    'india-old-tax','india-old-auth',clock_timestamp()-interval '1 minute',clock_timestamp()+interval '12 hours',null
  );
  old_terms := public.read_reviewed_regional_mandate_consent(brand,actor);
  legacy_accept := public.accept_reviewed_regional_mandate_consent(brand,actor,old_terms);
  legacy_claim := public.claim_inr_mandate_setup(brand,actor,setup_request,old_review,account,test_key)->>'status';
  if old_terms->>'firstDebitHoursFromSetup' is distinct from '78'
    or legacy_accept is distinct from 'accepted' or legacy_claim is distinct from 'consent_unavailable'
  then raise exception 'Legacy fixture expected 78/accepted/consent_unavailable, got %/%/%',
    old_terms->>'firstDebitHoursFromSetup',legacy_accept,legacy_claim; end if;

  update teviq_billing_private.regional_mandate_consent_reviews set withdrawn_at=clock_timestamp() where id=old_review;
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    review,contract_request,'IN',pg_temp.regional_contract_fixture('india'),0,50,
    'india-v2-tax','india-v2-auth',clock_timestamp()-interval '1 minute',clock_timestamp()+interval '12 hours',null,72
  );
  terms := public.read_reviewed_regional_mandate_consent(brand,actor);
  if terms->>'consentVersion' is distinct from 'regional-mandate-inr-72h-v2'
    or terms->>'firstDebitHoursFromSetup' is distinct from '72'
    or terms->>'authorizationWindowHours' is distinct from '6'
    or terms->>'minimumTrialHoursFromVerifiedAuthorization' is distinct from '66'
    or terms->>'maximumTrialHoursFromVerifiedAuthorization' is distinct from '72'
    or terms ? 'trialHoursFromVerifiedAuthorization'
    or public.accept_reviewed_regional_mandate_consent(brand,actor,old_terms) is distinct from 'consent_mismatch'
    or public.accept_reviewed_regional_mandate_consent(brand,actor,terms) is distinct from 'accepted'
    or (select accepted_terms from teviq_billing_private.regional_mandate_owner_consents where review_id=old_review)
      is distinct from old_terms
  then raise exception 'V2 consent did not preserve both exact timing versions'; end if;

  if public.claim_inr_mandate_setup(brand,actor,setup_request,review,account,test_key)->>'status'
    is distinct from 'provider_review_required'
  then raise exception 'Unreviewed account could claim setup'; end if;
  insert into teviq_billing_private.regional_mandate_test_setup_reviews values (
    scope,review,'plan_QaRegionalIndia',account,test_key,'india-72-test-provider',
    clock_timestamp()-interval '1 minute',clock_timestamp()+interval '12 hours',null
  );
  result := public.claim_inr_mandate_setup(brand,actor,setup_request,review,account,test_key);
  setup := (result#>>'{setup,setupAt}')::timestamptz;
  if result->>'status' is distinct from 'claimed' or setup is null
    or (result#>>'{setup,authorizationBefore}')::timestamptz is distinct from setup+interval '6 hours'
    or (result#>>'{setup,firstDebitAt}')::timestamptz is distinct from setup+interval '72 hours'
    or public.claim_inr_mandate_setup(brand,actor,setup_request,review,account,test_key)->>'status' is distinct from 'recover_only'
    or public.claim_inr_mandate_setup(brand,actor,other_request,review,account,test_key)->>'status' is distinct from 'earlier_setup_unresolved'
  then raise exception 'The 72-hour schedule or the one-shot claim changed'; end if;

  if public.bind_inr_mandate_setup_subscription(brand,actor,setup_request,review,account,test_key,
      subscription,setup+interval '1 second',setup+interval '6 hours',setup+interval '72 hours') is distinct from 'setup_unavailable'
    or public.bind_inr_mandate_setup_subscription(brand,actor,setup_request,review,account,test_key,
      subscription,setup,setup+interval '6 hours',setup+interval '72 hours') is distinct from 'bound'
    or public.bind_inr_mandate_setup_subscription(brand,actor,setup_request,review,account,test_key,
      'sub_Wrong',setup,setup+interval '6 hours',setup+interval '72 hours') is distinct from 'setup_unavailable'
  then raise exception 'Provider timestamp or identity mismatch was accepted'; end if;

  insert into teviq_billing_private.regional_paid_mandate_reviews values (
    operator_review,brand,actor,subscription,'cust_India72','pay_India72','order_India72',50,'INR',0,
    setup,setup,setup+interval '12 hours',null,'india-v2-consent','india-v2-verified-auth','india-v2-tax',setup_request
  );
  result := public.read_reviewed_regional_mandate_setup(brand,operator_id,operator_review);
  if result->>'status' is distinct from 'ready'
    or (result#>>'{review,firstDebitAt}')::timestamptz is distinct from setup+interval '72 hours'
  then raise exception 'Reviewed provisioning timing was not ready: %',result->>'status'; end if;

  if window_fence then
    begin
      -- Shift only the disposable claim and reviewed evidence in this subtransaction.
      -- Authorization was timely, but less than 66 hours of access is left.
      late_setup := setup-interval '7 hours';
      update teviq_billing_private.regional_mandate_setup_claims
        set setup_at=late_setup,authorization_before=late_setup+interval '6 hours',
            first_debit_at=late_setup+interval '72 hours',dispatch_before=late_setup+interval '6 hours'
        where request_id=setup_request;
      update teviq_billing_private.regional_paid_mandate_reviews
        set setup_at=late_setup,authorized_at=late_setup+interval '5 hours' where id=operator_review;
      late_review := public.read_reviewed_regional_mandate_setup(brand,operator_id,operator_review);
      if late_review->>'status' is distinct from 'ready' then raise exception 'Late activation fixture was not ready'; end if;
      perform public.provision_reviewed_regional_paid_mandate(brand,operator_id,operator_review,late_review->'review');
      raise exception 'Late provisioning obtained a shortened trial';
    exception when sqlstate 'PT409' then
      if sqlerrm is distinct from 'regional_trial_window_elapsed' then raise; end if;
    end;

    if exists (select from teviq_billing_private.regional_paid_mandates where provider_subscription_id=subscription)
      or exists (select from teviq_billing_private.regional_trials where brand_id=brand)
      or exists (select from teviq_billing_private.workspace_notifications where brand_id=brand)
      or exists (select from public.billing_verified_businesses
        where id=(result#>>'{review,businessId}')::uuid and (trial_consumed_at is not null or trial_subscription_id is not null))
      or public.read_reviewed_regional_mandate_setup(brand,operator_id,operator_review) is distinct from result
    then raise exception 'Rejected late provisioning mutated a mandate, lifetime slot, consent or notification'; end if;
  end if;
  activation_floor := clock_timestamp();
  provisioned := public.provision_reviewed_regional_paid_mandate(brand,operator_id,operator_review,result->'review');
  if provisioned is distinct from 'provisioned'
    or (select first_debit_hours from teviq_billing_private.regional_paid_mandates where provider_subscription_id=subscription)
      is distinct from 72
  then raise exception 'Verified provisioning failed to preserve the pinned timing: %',provisioned; end if;
  if window_fence then
    if not exists (select from teviq_billing_private.regional_trials
      where brand_id=brand and starts_at>=activation_floor and starts_at<=clock_timestamp()
        and expires_at=setup+interval '72 hours' and expires_at-starts_at>=interval '66 hours'
        and token_cap=500000 and cost_cap_microrupees=30000000)
    then raise exception 'Funded INR trial did not retain a full access window and approved caps'; end if;
  end if;

  -- Use only local historical fixture timestamps for signed first-cycle checks.
  first_debit := date_trunc('second',clock_timestamp())-interval '1 hour';
  paid_end := first_debit+interval '1 month';
  update teviq_billing_private.regional_paid_mandates
    set setup_at=first_debit-interval '72 hours',
        authorized_at=first_debit-interval '66 hours',
        first_debit_at=first_debit
    where provider_subscription_id=subscription;
  if carry_fixture then
    perform pg_temp.seed_regional_trial_carry_fixture(brand,subscription,first_debit);
  end if;
  if public.record_verified_regional_paid_cycle(brand,subscription,'pay_IndiaFirst','inv_IndiaFirst',
      'INR',99900,first_debit,paid_end,first_debit,'sha256:'||signed_digest) is distinct from 'signed_receipt_required'
  then raise exception 'Unsigned INR first debit obtained a paid cycle'; end if;
  if public.record_regional_subscription_charge_receipt(brand,subscription,'plan_QaRegionalIndia',
      'pay_IndiaFirst','inv_IndiaFirst','INR',99900,'evt_IndiaFirst',signed_digest)->>'status' is distinct from 'ready'
  then raise exception 'INR Test Mode charge fixture could not journal the signed receipt'; end if;
  if public.record_verified_regional_paid_cycle(brand,subscription,'pay_IndiaFirst','inv_IndiaFirst',
      'INR',99900,first_debit,paid_end,first_debit-interval '1 second','sha256:'||signed_digest) is distinct from 'invoice_mismatch'
    or public.record_verified_regional_paid_cycle(brand,subscription,'pay_IndiaFirst','inv_IndiaFirst',
      'INR',99900,first_debit-interval '1 second',paid_end,first_debit-interval '1 second','sha256:'||signed_digest)
      is distinct from 'cycle_boundary_mismatch'
  then raise exception 'An early simulated payment obtained INR paid access'; end if;
  provisioned := public.record_verified_regional_paid_cycle(brand,subscription,'pay_IndiaFirst','inv_IndiaFirst',
      'INR',99900,first_debit,paid_end,first_debit,'sha256:'||signed_digest);
  if provisioned is distinct from 'recorded'
    or public.record_verified_regional_paid_cycle(brand,subscription,'pay_IndiaFirst','inv_IndiaFirst',
      'INR',99900,first_debit,paid_end,first_debit,'sha256:'||signed_digest) is distinct from 'already_recorded'
    or (select count(*) from teviq_billing_private.regional_paid_cycles where provider_subscription_id=subscription
      and total_minor=99900 and included_tokens=1000000)<>1
    or exists(select from public.billing_subscriptions where brand_id=brand)
  then raise exception 'The scheduled INR payment did not produce exactly one isolated 1,000-credit cycle: %',provisioned; end if;

  if has_function_privilege('authenticated','public.claim_inr_mandate_setup(text,text,uuid,uuid,text,text)','execute')
    or has_function_privilege('anon','public.bind_inr_mandate_setup_subscription(text,text,uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz)','execute')
  then raise exception 'INR setup exposed a privileged RPC'; end if;
end;
$india_timing$;
