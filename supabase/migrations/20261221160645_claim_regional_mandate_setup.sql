-- Reviewed operations attests the exact subscription consent, plan and Test
-- Mode scope. No merchant credentials, approvals or provider payloads are seeded.
create table teviq_billing_private.regional_mandate_test_setup_reviews (
  id uuid primary key,
  consent_review_id uuid not null references teviq_billing_private.regional_mandate_consent_reviews(id),
  provider_plan_id text not null references teviq_billing_private.regional_credit_test_plan_attestations(provider_plan_id),
  provider_test_account_id text not null check (provider_test_account_id ~ '^acc_[A-Za-z0-9]{1,80}$'),
  provider_test_key_id text not null check (provider_test_key_id ~ '^rzp_test_[A-Za-z0-9]{1,80}$'),
  evidence_reference text not null check (evidence_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  reviewed_at timestamptz not null check (isfinite(reviewed_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at>reviewed_at),
  withdrawn_at timestamptz check (isfinite(withdrawn_at) and withdrawn_at>=reviewed_at)
);
create unique index regional_mandate_test_setup_review_current_idx
  on teviq_billing_private.regional_mandate_test_setup_reviews(consent_review_id) where withdrawn_at is null;

-- No timeout, replacement consent or transport retry opens a second provider
-- create opportunity. The staging dispatch fence does not reserve a trial slot.
create table teviq_billing_private.regional_mandate_setup_claims (
  request_id uuid primary key,
  brand_id text not null unique references public.brands(id),
  business_id uuid not null unique references public.billing_verified_businesses(id),
  consent_review_id uuid not null references teviq_billing_private.regional_mandate_owner_consents(review_id),
  setup_review_id uuid not null references teviq_billing_private.regional_mandate_test_setup_reviews(id),
  setup_at timestamptz not null check (isfinite(setup_at) and setup_at=date_trunc('second',setup_at)),
  authorization_before timestamptz not null check (authorization_before=setup_at+interval '6 hours'),
  first_debit_at timestamptz not null check (first_debit_at=setup_at+interval '78 hours'),
  dispatch_before timestamptz not null check (dispatch_before>setup_at and dispatch_before<=authorization_before),
  evidence jsonb not null check (jsonb_typeof(evidence)='object')
);
alter table teviq_billing_private.regional_mandate_test_setup_reviews enable row level security;
alter table teviq_billing_private.regional_mandate_setup_claims enable row level security;
revoke all on teviq_billing_private.regional_mandate_test_setup_reviews,
  teviq_billing_private.regional_mandate_setup_claims from public,anon,authenticated,service_role;

create function public.claim_reviewed_regional_mandate_setup(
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
    insert into teviq_billing_private.regional_mandate_setup_claims
      (request_id,brand_id,business_id,consent_review_id,setup_review_id,setup_at,authorization_before,first_debit_at,dispatch_before,evidence)
    values (p_request,p_brand,contract.business_id,p_consent_review,approval.id,setup_time,
      setup_time+interval '6 hours',setup_time+interval '78 hours',least(valid_until,setup_time+interval '6 hours'),pinned_evidence)
    on conflict do nothing returning * into claim;
    if not found then return jsonb_build_object('status','earlier_setup_unresolved'); end if;
    if claim.dispatch_before<=clock_timestamp() then raise exception 'regional_mandate_setup_claim_expired'; end if;
    result_status := 'claimed';
  end if;

  return jsonb_build_object('status',result_status,'setup',jsonb_build_object(
    'requestId',claim.request_id,'setupAt',claim.setup_at,'authorizationBefore',claim.authorization_before,
    'firstDebitAt',claim.first_debit_at,'dispatchBefore',claim.dispatch_before,'evidence',claim.evidence
  ));
end;
$$;
revoke all on function public.claim_reviewed_regional_mandate_setup(text,text,uuid,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.claim_reviewed_regional_mandate_setup(text,text,uuid,uuid,text,text) to service_role;
