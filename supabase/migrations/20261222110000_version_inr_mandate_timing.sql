-- Version the timing on new reviewed INR consent. Existing consent snapshots,
-- setup claims and mandates retain their original 78-hour timing.
alter table teviq_billing_private.regional_mandate_consent_reviews
  add column first_debit_hours integer not null default 78
    check (first_debit_hours=78 or (first_debit_hours=72 and country_code='IN'
      and contract_terms->>'commercialVersion' is not distinct from 'credit-subscription-inr-v2'
      and contract_terms->>'currency' is not distinct from 'INR'
      and expires_at<=reviewed_at+interval '24 hours'));

alter table teviq_billing_private.regional_mandate_setup_claims
  drop constraint regional_mandate_setup_claims_check1,
  add column first_debit_hours integer not null default 78 check (first_debit_hours in (72,78)),
  add column provider_subscription_id text unique
    check (provider_subscription_id is null or (first_debit_hours=72 and provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,120}$')),
  add constraint regional_mandate_setup_claims_first_debit_at_check
    check (first_debit_at=setup_at+make_interval(hours=>first_debit_hours));

alter table teviq_billing_private.regional_paid_mandate_reviews
  add column setup_request_id uuid unique references teviq_billing_private.regional_mandate_setup_claims(request_id);

alter table teviq_billing_private.regional_paid_mandates
  drop constraint regional_paid_mandates_check2,
  add column first_debit_hours integer not null default 78
    check (first_debit_hours=78 or (first_debit_hours=72 and currency='INR' and commercial_version='credit-subscription-inr-v2')),
  add constraint regional_paid_mandates_first_debit_at_check
    check (first_debit_at=setup_at+make_interval(hours=>first_debit_hours));

create or replace function teviq_billing_private.read_current_regional_mandate_consent(p_brand text,p_actor text)
returns jsonb language plpgsql set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  review teviq_billing_private.regional_mandate_consent_reviews%rowtype;
  plan_expires_at timestamptz;
  valid_until timestamptz;
  net_minor bigint;
begin
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found then return null; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=p_actor for share;
  if not found then return null; end if;

  -- Reuse canonical country, owner, business, legacy history and plan checks.
  -- The workspace row lock and existing reservation limit this to exact replay.
  if public.reserve_reviewed_regional_credit_contract(p_brand,p_actor,contract.request_id,contract.terms)
      is distinct from 'already_reserved'
  then return null; end if;
  if not exists (select from public.billing_verified_businesses
    where id=contract.business_id and trial_subscription_id is null and trial_consumed_at is null)
    or exists (select from teviq_billing_private.regional_paid_mandates where brand_id=p_brand)
  then return null; end if;

  select * into review from teviq_billing_private.regional_mandate_consent_reviews
    where contract_request_id=contract.request_id and withdrawn_at is null for share;
  if not found or (review.country_code,review.contract_terms) is distinct from (contract.country_code,contract.terms)
    or review.reviewed_at>clock_timestamp()
  then return null; end if;
  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version;
  valid_until := least(review.expires_at,plan_expires_at);
  net_minor := (contract.terms->>'amountMinor')::bigint;
  if plan_expires_at is null or valid_until<=clock_timestamp() or net_minor+review.tax_minor>2147483647 then return null; end if;

  return jsonb_build_object(
    'terms',jsonb_build_object(
      'consentVersion',case review.first_debit_hours when 72 then 'regional-mandate-inr-72h-v2' else 'regional-mandate-v1' end,'reviewId',review.id,'countryCode',contract.country_code,
      'countryPolicyVersion',contract.policy_version,'priceVersion',contract.commercial_version,'currency',contract.currency,
      'netMinor',net_minor,'taxMinor',review.tax_minor,'totalMinor',net_minor+review.tax_minor,
      'authorizationMinor',review.authorization_minor,'billingInterval',contract.terms->>'interval',
      'billingIntervalCount',contract.terms->'intervalCount','monthlyCredits',contract.terms->'monthlyCredits',
      'channels',contract.terms->'channels','authorizationWindowHours',6,
      'firstDebitHoursFromSetup',review.first_debit_hours,'validUntil',valid_until
    ) || case review.first_debit_hours when 72 then
      jsonb_build_object('minimumTrialHoursFromVerifiedAuthorization',66,'maximumTrialHoursFromVerifiedAuthorization',72)
    else jsonb_build_object('trialHoursFromVerifiedAuthorization',72) end,
    'contractRequestId',contract.request_id,'contractTerms',contract.terms,'taxReviewReference',review.tax_review_reference,
    'authorizationReviewReference',review.authorization_review_reference
  );
end;
$$;

create or replace function public.claim_reviewed_regional_mandate_setup(
  p_brand text,p_actor text,p_request uuid,p_consent_review uuid,p_test_account text,p_test_key text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  reviewed jsonb;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  consent teviq_billing_private.regional_mandate_owner_consents%rowtype;
  approval teviq_billing_private.regional_mandate_test_setup_reviews%rowtype;
  plan teviq_billing_private.regional_credit_test_plan_attestations%rowtype;
  claim teviq_billing_private.regional_mandate_setup_claims%rowtype;
  pinned_evidence jsonb;
  valid_until timestamptz;
  checked_at timestamptz;
  setup_time timestamptz;
  result_status text;
begin
  if p_request is null or p_consent_review is null
    or p_test_account is null or p_test_account !~ '^acc_[A-Za-z0-9]{1,80}$'
    or p_test_key is null or p_test_key !~ '^rzp_test_[A-Za-z0-9]{1,80}$'
  then return jsonb_build_object('status','setup_unavailable'); end if;

  -- Reuse the locked current owner, reviewed country, contract, business,
  -- trial and provider plan checks. This never issues a new reservation.
  reviewed := teviq_billing_private.read_current_regional_mandate_consent(p_brand,p_actor);
  if reviewed is null or reviewed#>>'{terms,reviewId}' is distinct from p_consent_review::text
  then return jsonb_build_object('status','consent_unavailable'); end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and request_id=(reviewed->>'contractRequestId')::uuid;
  if not found then return jsonb_build_object('status','consent_unavailable'); end if;
  select * into consent from teviq_billing_private.regional_mandate_owner_consents
    where review_id=p_consent_review for share;
  if not found or (consent.owner_id,consent.contract_request_id,consent.accepted_contract_terms,
      consent.accepted_terms,consent.tax_review_reference,consent.authorization_review_reference)
    is distinct from (p_actor,contract.request_id,reviewed->'contractTerms',reviewed->'terms',
      reviewed->>'taxReviewReference',reviewed->>'authorizationReviewReference')
  then return jsonb_build_object('status','consent_required'); end if;

  select * into approval from teviq_billing_private.regional_mandate_test_setup_reviews
    where consent_review_id=p_consent_review and withdrawn_at is null for share;
  if not found or (approval.provider_plan_id,approval.provider_test_account_id,approval.provider_test_key_id)
    is distinct from (contract.provider_plan_id,p_test_account,p_test_key)
    or approval.reviewed_at>clock_timestamp()
  then return jsonb_build_object('status','provider_review_required'); end if;
  select * into plan from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id;
  if not found then return jsonb_build_object('status','provider_review_required'); end if;
  valid_until := least((consent.accepted_terms->>'validUntil')::timestamptz,approval.expires_at);
  checked_at := clock_timestamp();
  if valid_until<=checked_at then return jsonb_build_object('status','setup_unavailable'); end if;

  pinned_evidence := jsonb_build_object(
    'ownerId',consent.owner_id,'contractRequestId',contract.request_id,'contractTerms',consent.accepted_contract_terms,
    'consentTerms',consent.accepted_terms,'consentedAt',consent.accepted_at,
    'taxReviewReference',consent.tax_review_reference,'authorizationReviewReference',consent.authorization_review_reference,
    'providerTestAccountId',approval.provider_test_account_id,'providerTestKeyId',approval.provider_test_key_id,
    'providerScopeReference',approval.evidence_reference,'providerScopeReviewedAt',approval.reviewed_at,
    'providerScopeExpiresAt',approval.expires_at,'planEvidenceReference',plan.evidence_reference,
    'planVerifiedAt',plan.verified_at,'planExpiresAt',plan.expires_at
  );
  select * into claim from teviq_billing_private.regional_mandate_setup_claims where brand_id=p_brand;
  if found then
    if (claim.request_id,claim.business_id,claim.consent_review_id,claim.setup_review_id,claim.evidence)
      is distinct from (p_request,contract.business_id,p_consent_review,approval.id,pinned_evidence)
    then return jsonb_build_object('status','earlier_setup_unresolved'); end if;
    if claim.dispatch_before<=checked_at then return jsonb_build_object('status','earlier_setup_unresolved'); end if;
    result_status := 'recover_only';
  else
    setup_time := date_trunc('second',checked_at);
    if reviewed#>>'{terms,consentVersion}'='regional-mandate-inr-72h-v2'
      and valid_until<setup_time+interval '6 hours'
    then return jsonb_build_object('status','setup_unavailable'); end if;
    insert into teviq_billing_private.regional_mandate_setup_claims
      (request_id,brand_id,business_id,consent_review_id,setup_review_id,setup_at,authorization_before,first_debit_at,dispatch_before,evidence,first_debit_hours)
    values (p_request,p_brand,contract.business_id,p_consent_review,approval.id,setup_time,
      setup_time+interval '6 hours',setup_time+make_interval(hours=>(reviewed#>>'{terms,firstDebitHoursFromSetup}')::int),
      least(valid_until,setup_time+interval '6 hours'),pinned_evidence,(reviewed#>>'{terms,firstDebitHoursFromSetup}')::int)
    on conflict do nothing returning * into claim;
    if not found then return jsonb_build_object('status','earlier_setup_unresolved'); end if;
    if claim.dispatch_before<=clock_timestamp() then raise exception 'regional_mandate_setup_claim_expired'; end if;
    result_status := 'claimed';
  end if;

  return jsonb_build_object('status',result_status,'setup',jsonb_build_object(
    'requestId',claim.request_id,'setupAt',claim.setup_at,'authorizationBefore',claim.authorization_before,
    'firstDebitAt',claim.first_debit_at,'dispatchBefore',claim.dispatch_before,'evidence',claim.evidence
  ) || case claim.first_debit_hours when 72 then jsonb_build_object('providerSubscriptionId',claim.provider_subscription_id)
      else '{}'::jsonb end);
end;
$$;

-- Refuse legacy consent before acquiring a one-shot dispatch claim.
create function public.claim_inr_mandate_setup(
  p_brand text,p_actor text,p_request uuid,p_consent_review uuid,p_test_account text,p_test_key text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare reviewed jsonb;
begin
  reviewed := teviq_billing_private.read_current_regional_mandate_consent(p_brand,p_actor);
  if (reviewed#>>'{terms,consentVersion}',reviewed#>>'{terms,reviewId}')
    is distinct from ('regional-mandate-inr-72h-v2',p_consent_review::text)
  then return jsonb_build_object('status','consent_unavailable'); end if;
  return public.claim_reviewed_regional_mandate_setup(p_brand,p_actor,p_request,p_consent_review,p_test_account,p_test_key);
end;
$$;
revoke all on function public.claim_inr_mandate_setup(text,text,uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.claim_inr_mandate_setup(text,text,uuid,uuid,text,text) to service_role;

-- Store the only provider identity the owner route may recover. The one-shot
-- claim remains fenced when provider creation or this write is uncertain.
create function public.bind_inr_mandate_setup_subscription(
  p_brand text,p_actor text,p_request uuid,p_consent_review uuid,p_test_account text,p_test_key text,
  p_subscription text,p_provider_created_at timestamptz,p_provider_expire_by timestamptz,p_provider_start_at timestamptz
) returns text language plpgsql security definer set search_path='' as $$
declare
  state jsonb;
  claim teviq_billing_private.regional_mandate_setup_claims%rowtype;
begin
  if p_subscription is null or p_subscription !~ '^sub_[A-Za-z0-9]{1,120}$'
    or not exists (select from teviq_billing_private.regional_mandate_setup_claims
      where request_id=p_request and brand_id=p_brand and first_debit_hours=72)
  then return 'setup_unavailable'; end if;
  state := public.claim_inr_mandate_setup(p_brand,p_actor,p_request,p_consent_review,p_test_account,p_test_key);
  if state->>'status' is distinct from 'recover_only' then return 'setup_unavailable'; end if;
  select * into claim from teviq_billing_private.regional_mandate_setup_claims
    where request_id=p_request and brand_id=p_brand for update;
  if not found or claim.dispatch_before<=clock_timestamp()
    or (claim.setup_at,claim.authorization_before,claim.first_debit_at)
      is distinct from (p_provider_created_at,p_provider_expire_by,p_provider_start_at)
  then return 'setup_unavailable'; end if;
  if claim.provider_subscription_id is not null then
    if claim.provider_subscription_id=p_subscription then return 'bound'; end if;
    return 'setup_unavailable';
  end if;
  update teviq_billing_private.regional_mandate_setup_claims set provider_subscription_id=p_subscription
    where request_id=p_request;
  return 'bound';
exception when unique_violation then return 'setup_unavailable';
end;
$$;
revoke all on function public.bind_inr_mandate_setup_subscription(text,text,uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz)
  from public,anon,authenticated,service_role;
grant execute on function public.bind_inr_mandate_setup_subscription(text,text,uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz)
  to service_role;

create or replace function teviq_billing_private.read_current_regional_mandate_review(p_brand text,p_operator text,p_review uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  review teviq_billing_private.regional_paid_mandate_reviews%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  business public.billing_verified_businesses%rowtype;
  plan_expires_at timestamptz;
  net_minor bigint;
  setup_claim teviq_billing_private.regional_mandate_setup_claims%rowtype;
  debit_hours integer := 78;
  now_at timestamptz;
begin
  perform 1 from public.platform_team_members where user_id=p_operator and role='platform_owner' and status='active'
    and verified_at<=clock_timestamp() for share;
  if not found then return jsonb_build_object('status','operator_unavailable'); end if;
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select * into review from teviq_billing_private.regional_paid_mandate_reviews where id=p_review and brand_id=p_brand for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;

  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=review.owner_id for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=review.owner_id and currency=review.currency for share;
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  select b.* into business from public.billing_verified_businesses b
    join public.billing_verified_business_workspaces link on link.business_id=b.id and link.brand_id=p_brand
    where b.id=contract.business_id for update of b;
  if not found or business.trial_consumed_at is not null
    or (business.trial_subscription_id is not null and business.trial_subscription_id<>p_review)
    or public.resolve_reviewed_workspace_billing_market(p_brand,review.owner_id) is null
    or exists (select from public.billing_subscriptions where brand_id=p_brand or provider_subscription_id=review.provider_subscription_id)
    or exists (select from public.billing_orders where brand_id=p_brand)
    or exists (select from public.ai_wallet_recharges where brand_id=p_brand)
    or exists (select from public.ai_credit_ledger where brand_id=p_brand)
    or exists (select from public.ai_credit_accounts where brand_id=p_brand and (available_subpaise>0 or reserved_subpaise>0))
    or exists (select from public.ai_trial_limits where brand_id=p_brand and (access_mode='internal' or (enabled and ends_at>clock_timestamp())))
  then return jsonb_build_object('status','review_unavailable'); end if;

  select * into setup_claim from teviq_billing_private.regional_mandate_setup_claims
    where business_id=contract.business_id and first_debit_hours=72 for share;
  if found then
    if (setup_claim.request_id,setup_claim.brand_id,setup_claim.provider_subscription_id,setup_claim.setup_at)
      is distinct from (review.setup_request_id,review.brand_id,review.provider_subscription_id,review.setup_at)
      or setup_claim.evidence->>'ownerId' is distinct from review.owner_id
      or setup_claim.evidence->>'contractRequestId' is distinct from contract.request_id::text
      or setup_claim.evidence#>>'{contractTerms,providerPlanId}' is distinct from contract.provider_plan_id
      or (setup_claim.evidence#>>'{consentTerms,authorizationMinor}')::integer is distinct from review.authorization_minor
      or (setup_claim.evidence#>>'{consentTerms,taxMinor}')::integer is distinct from review.tax_minor
      or setup_claim.evidence->>'taxReviewReference' is distinct from review.tax_review_reference
    then return jsonb_build_object('status','review_unavailable'); end if;
    debit_hours := setup_claim.first_debit_hours;
  elsif review.setup_request_id is not null then
    return jsonb_build_object('status','review_unavailable');
  end if;

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  now_at := clock_timestamp();
  net_minor := (contract.terms->>'amountMinor')::bigint;
  if not found or plan_expires_at is null or least(plan_expires_at,review.expires_at,review.setup_at+make_interval(hours=>debit_hours))<=now_at
    or review.withdrawn_at is not null or review.authorized_at>now_at or net_minor+review.tax_minor>2147483647
  then return jsonb_build_object('status','review_unavailable'); end if;

  return jsonb_build_object('status','ready','review',jsonb_build_object(
    'reviewId',review.id,'businessId',business.id,'ownerId',review.owner_id,'providerSubscriptionId',review.provider_subscription_id,
    'providerCustomerId',review.provider_customer_id,'providerPlanId',contract.provider_plan_id,'commercialVersion',contract.commercial_version,
    'currency',review.currency,'netMinor',net_minor,'taxMinor',review.tax_minor,'totalMinor',net_minor+review.tax_minor,
    'authorizationPaymentId',review.authorization_payment_id,'authorizationOrderId',review.authorization_order_id,
    'authorizationMinor',review.authorization_minor,'setupAt',review.setup_at,'authorizedAt',review.authorized_at,
    'firstDebitAt',review.setup_at+make_interval(hours=>debit_hours),'expiresAt',least(plan_expires_at,review.expires_at,review.setup_at+make_interval(hours=>debit_hours)),
    'consentReference',review.consent_reference,'authorizationReference',review.authorization_reference,'taxReviewReference',review.tax_review_reference
  ) || case debit_hours when 72 then
    jsonb_build_object('setupRequestId',setup_claim.request_id,'firstDebitHoursFromSetup',debit_hours)
  else '{}'::jsonb end);
end;
$$;

create or replace function public.provision_reviewed_regional_paid_mandate(
  p_brand text,p_operator text,p_review uuid,p_verified_review jsonb
) returns text language plpgsql security definer set search_path = '' as $$
declare
  reviewed jsonb;
begin
  reviewed := teviq_billing_private.read_current_regional_mandate_review(p_brand,p_operator,p_review);
  if reviewed->>'status' is distinct from 'ready' then return reviewed->>'status'; end if;
  if reviewed->'review' is distinct from p_verified_review then return 'review_mismatch'; end if;
  if exists (select from teviq_billing_private.regional_paid_mandates
    where reviewed_setup_id=p_review and provider_subscription_id=p_verified_review->>'providerSubscriptionId')
  then return 'already_provisioned'; end if;

  insert into teviq_billing_private.regional_paid_mandates
    (provider_subscription_id,brand_id,owner_id,provider_plan_id,commercial_version,currency,net_minor,tax_minor,total_minor,
     setup_at,authorized_at,first_debit_at,review_reference,review_required,reviewed_setup_id,provisioned_by,first_debit_hours)
  values (p_verified_review->>'providerSubscriptionId',p_brand,p_verified_review->>'ownerId',p_verified_review->>'providerPlanId',
    p_verified_review->>'commercialVersion',p_verified_review->>'currency',(p_verified_review->>'netMinor')::integer,
    (p_verified_review->>'taxMinor')::integer,(p_verified_review->>'totalMinor')::integer,
    (p_verified_review->>'setupAt')::timestamptz,(p_verified_review->>'authorizedAt')::timestamptz,
    (p_verified_review->>'firstDebitAt')::timestamptz,p_review::text,false,p_review,p_operator,coalesce((p_verified_review->>'firstDebitHoursFromSetup')::integer,78))
  on conflict do nothing;
  if not found then return 'mandate_conflict'; end if;

  -- Reserve the same lifetime trial slot as the legacy path, but leave
  -- consumption to the verified regional trial activation transaction.
  update public.billing_verified_businesses set trial_subscription_id=p_review
    where id=(p_verified_review->>'businessId')::uuid;
  if (p_verified_review->>'expiresAt')::timestamptz<=clock_timestamp() then raise exception 'regional_mandate_review_expired'; end if;
  return 'provisioned';
end;
$$;
