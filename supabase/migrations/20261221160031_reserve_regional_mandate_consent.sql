-- Reviewed operations provides explicit tax and authorization terms for one
-- frozen reservation. This migration does not seed approvals or offer a writer.
create table teviq_billing_private.regional_mandate_consent_reviews (
  id uuid primary key,
  contract_request_id uuid not null references teviq_billing_private.regional_credit_contract_reservations(request_id),
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  contract_terms jsonb not null check (jsonb_typeof(contract_terms)='object'),
  tax_minor integer not null check (tax_minor>=0),
  authorization_minor integer not null check (authorization_minor>0),
  tax_review_reference text not null check (tax_review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  authorization_review_reference text not null check (authorization_review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  reviewed_at timestamptz not null check (isfinite(reviewed_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at>reviewed_at),
  withdrawn_at timestamptz check (isfinite(withdrawn_at) and withdrawn_at>=reviewed_at)
);
create unique index regional_mandate_consent_review_current_idx
  on teviq_billing_private.regional_mandate_consent_reviews(contract_request_id) where withdrawn_at is null;

create table teviq_billing_private.regional_mandate_owner_consents (
  review_id uuid primary key references teviq_billing_private.regional_mandate_consent_reviews(id),
  owner_id text not null,
  contract_request_id uuid not null references teviq_billing_private.regional_credit_contract_reservations(request_id),
  accepted_contract_terms jsonb not null check (jsonb_typeof(accepted_contract_terms)='object'),
  accepted_terms jsonb not null check (jsonb_typeof(accepted_terms)='object'),
  tax_review_reference text not null,
  authorization_review_reference text not null,
  accepted_at timestamptz not null default clock_timestamp()
);

alter table teviq_billing_private.regional_mandate_consent_reviews enable row level security;
alter table teviq_billing_private.regional_mandate_owner_consents enable row level security;
revoke all on teviq_billing_private.regional_mandate_consent_reviews,
  teviq_billing_private.regional_mandate_owner_consents from public,anon,authenticated,service_role;

create function teviq_billing_private.read_current_regional_mandate_consent(p_brand text,p_actor text)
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
      'consentVersion','regional-mandate-v1','reviewId',review.id,'countryCode',contract.country_code,
      'countryPolicyVersion',contract.policy_version,'priceVersion',contract.commercial_version,'currency',contract.currency,
      'netMinor',net_minor,'taxMinor',review.tax_minor,'totalMinor',net_minor+review.tax_minor,
      'authorizationMinor',review.authorization_minor,'billingInterval',contract.terms->>'interval',
      'billingIntervalCount',contract.terms->'intervalCount','monthlyCredits',contract.terms->'monthlyCredits',
      'channels',contract.terms->'channels','authorizationWindowHours',6,
      'trialHoursFromVerifiedAuthorization',72,'firstDebitHoursFromSetup',78,'validUntil',valid_until
    ),
    'contractRequestId',contract.request_id,'contractTerms',contract.terms,'taxReviewReference',review.tax_review_reference,
    'authorizationReviewReference',review.authorization_review_reference
  );
end;
$$;
revoke all on function teviq_billing_private.read_current_regional_mandate_consent(text,text)
  from public,anon,authenticated,service_role;

create function public.read_reviewed_regional_mandate_consent(p_brand text,p_actor text)
returns jsonb language sql security definer set search_path='' as $$
  select teviq_billing_private.read_current_regional_mandate_consent(p_brand,p_actor)->'terms';
$$;

create function public.accept_reviewed_regional_mandate_consent(p_brand text,p_actor text,p_terms jsonb)
returns text language plpgsql security definer set search_path='' as $$
declare
  reviewed jsonb;
  existing teviq_billing_private.regional_mandate_owner_consents%rowtype;
  review_id uuid;
begin
  reviewed := teviq_billing_private.read_current_regional_mandate_consent(p_brand,p_actor);
  if reviewed is null then return 'consent_unavailable'; end if;
  if reviewed->'terms' is distinct from p_terms then return 'consent_mismatch'; end if;
  review_id := (p_terms->>'reviewId')::uuid;
  insert into teviq_billing_private.regional_mandate_owner_consents
    (review_id,owner_id,contract_request_id,accepted_contract_terms,accepted_terms,tax_review_reference,authorization_review_reference)
  values (review_id,p_actor,(reviewed->>'contractRequestId')::uuid,reviewed->'contractTerms',p_terms,
    reviewed->>'taxReviewReference',reviewed->>'authorizationReviewReference')
  on conflict do nothing;
  if found then
    if (p_terms->>'validUntil')::timestamptz<=clock_timestamp() then raise exception 'regional_mandate_consent_expired'; end if;
    return 'accepted';
  end if;

  select * into existing from teviq_billing_private.regional_mandate_owner_consents consent
    where consent.review_id=(p_terms->>'reviewId')::uuid;
  if (existing.owner_id,existing.contract_request_id,existing.accepted_contract_terms,existing.accepted_terms,
      existing.tax_review_reference,existing.authorization_review_reference)
    is not distinct from (p_actor,(reviewed->>'contractRequestId')::uuid,reviewed->'contractTerms',p_terms,
      reviewed->>'taxReviewReference',reviewed->>'authorizationReviewReference')
  then return 'already_accepted'; end if;
  return 'consent_mismatch';
end;
$$;
revoke all on function public.read_reviewed_regional_mandate_consent(text,text),
  public.accept_reviewed_regional_mandate_consent(text,text,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.read_reviewed_regional_mandate_consent(text,text),
  public.accept_reviewed_regional_mandate_consent(text,text,jsonb) to service_role;
