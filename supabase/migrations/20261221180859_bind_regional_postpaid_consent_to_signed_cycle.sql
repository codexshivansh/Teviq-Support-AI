-- Regional consent evidence is independent of a legacy INR usage cycle.
-- No approval rows, provider authorization or exposure are installed here.
create table teviq_billing_private.regional_postpaid_terms_reviews (
  id uuid primary key,
  currency text not null,
  commercial_version text not null references teviq_billing_private.regional_credit_contract_terms(commercial_version),
  terms_version text not null check (terms_version ~ '^[a-z0-9][a-z0-9._-]{0,95}$'),
  document_sha256 text not null check (document_sha256 ~ '^[a-f0-9]{64}$'),
  review_reference text not null check (review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  reviewed_by text not null,
  reviewed_at timestamptz not null check (isfinite(reviewed_at)),
  review_before timestamptz not null check (isfinite(review_before) and review_before>reviewed_at),
  supersedes_id uuid unique references teviq_billing_private.regional_postpaid_terms_reviews(id),
  superseded_at timestamptz check (isfinite(superseded_at) and superseded_at>=reviewed_at),
  unique (commercial_version,terms_version),
  check ((currency,commercial_version) in (('INR','credit-subscription-inr-v2'),('USD','credit-subscription-usd-v1')))
);
create unique index regional_postpaid_one_current_terms
  on teviq_billing_private.regional_postpaid_terms_reviews(commercial_version) where superseded_at is null;

create table teviq_billing_private.regional_postpaid_owner_consents (
  id uuid primary key,
  brand_id text not null,
  actor_id text not null,
  contract_request_id uuid not null references teviq_billing_private.regional_credit_contract_reservations(request_id),
  paid_cycle_payment_id text not null references teviq_billing_private.regional_paid_cycles(payment_id),
  terms_review_id uuid not null references teviq_billing_private.regional_postpaid_terms_reviews(id),
  currency text not null,
  rate_version text not null,
  rate_amount_minor bigint not null,
  rate_token_quantity bigint not null check (rate_token_quantity=1000000),
  cap_minor bigint not null check (cap_minor>0),
  consent_evidence_sha256 text not null unique check (consent_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  consented_at timestamptz not null check (isfinite(consented_at)),
  consent_before timestamptz not null check (isfinite(consent_before) and consent_before>consented_at),
  revoked_at timestamptz check (isfinite(revoked_at) and revoked_at>=consented_at),
  revoked_by text,
  foreign key (brand_id,currency) references teviq_billing_private.regional_credit_contract_reservations(brand_id,currency),
  unique (brand_id,paid_cycle_payment_id),
  check ((revoked_at is null)=(revoked_by is null)),
  check ((currency,rate_version,rate_amount_minor) in (
    ('INR','credit-recharge-inr-v2',20000),('USD','credit-recharge-usd-v1',399)
  ))
);
alter table teviq_billing_private.regional_postpaid_terms_reviews enable row level security;
alter table teviq_billing_private.regional_postpaid_owner_consents enable row level security;
revoke all on teviq_billing_private.regional_postpaid_terms_reviews,teviq_billing_private.regional_postpaid_owner_consents
  from public,anon,authenticated,service_role;

-- Private operator entry requires a current verified Platform Owner and
-- an archived qualified review. Replacing terms preserves the old revision.
create function teviq_billing_private.record_reviewed_regional_postpaid_terms(
  p_id uuid,p_operator text,p_currency text,p_terms_version text,p_document_sha256 text,
  p_review_reference text,p_review_before timestamptz,p_prior uuid
) returns text language plpgsql volatile set search_path='' as $$
declare
  commercial text;
  current_terms uuid;
  existing teviq_billing_private.regional_postpaid_terms_reviews%rowtype;
  observed_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_id is null or p_id=p_prior
    or p_currency is null or p_currency not in ('INR','USD')
    or p_terms_version is null or p_terms_version !~ '^[a-z0-9][a-z0-9._-]{0,95}$'
    or p_document_sha256 is null or p_document_sha256 !~ '^[a-f0-9]{64}$'
    or p_review_reference is null or p_review_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
    or p_review_before is null or not isfinite(p_review_before)
  then return 'terms_unavailable'; end if;

  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.platform_team_members where user_id=p_operator and role='platform_owner' and status='active'
    and verified_at<=clock_timestamp() for share;
  if not found then return 'terms_unavailable'; end if;
  commercial := case p_currency when 'INR' then 'credit-subscription-inr-v2' else 'credit-subscription-usd-v1' end;
  perform 1 from teviq_billing_private.regional_credit_contract_terms
    where commercial_version=commercial and currency=p_currency and retired_at is null for share;
  if not found then return 'terms_unavailable'; end if;

  select * into existing from teviq_billing_private.regional_postpaid_terms_reviews where id=p_id;
  if found then
    if (existing.currency,existing.terms_version,existing.document_sha256,existing.review_reference,
        existing.reviewed_by,existing.review_before,existing.supersedes_id)
      is distinct from (p_currency,p_terms_version,p_document_sha256,p_review_reference,p_operator,p_review_before,p_prior)
    then return 'conflict'; end if;
    return 'already_recorded';
  end if;
  select id into current_terms from teviq_billing_private.regional_postpaid_terms_reviews
    where commercial_version=commercial and superseded_at is null for update;
  if current_terms is distinct from p_prior or exists (
    select from teviq_billing_private.regional_postpaid_terms_reviews
      where commercial_version=commercial and terms_version=p_terms_version
  ) then return 'terms_changed'; end if;
  observed_at := clock_timestamp();
  if p_review_before<=observed_at then return 'terms_unavailable'; end if;
  update teviq_billing_private.regional_postpaid_terms_reviews set superseded_at=observed_at where id=p_prior;
  insert into teviq_billing_private.regional_postpaid_terms_reviews
    (id,currency,commercial_version,terms_version,document_sha256,review_reference,reviewed_by,reviewed_at,review_before,supersedes_id)
  values(p_id,p_currency,commercial,p_terms_version,p_document_sha256,p_review_reference,p_operator,observed_at,p_review_before,p_prior);
  return 'recorded';
end;
$$;

-- The active signed regional cycle is independent of the dormant legacy
-- postpaid journal. Only the current reviewed owner can see this snapshot.
create function teviq_billing_private.read_regional_postpaid_consent_offer(p_brand text,p_actor text)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  paid jsonb;
  terms teviq_billing_private.regional_postpaid_terms_reviews%rowtype;
  consent_before timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_actor is null or p_brand='teviq'
  then return null; end if;
  perform pg_advisory_xact_lock(71224701);
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=p_actor;
  if not found then return null; end if;
  paid := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,contract.currency,'widget');
  if paid->>'contractRequestId' is distinct from contract.request_id::text then return null; end if;
  select * into terms from teviq_billing_private.regional_postpaid_terms_reviews
    where commercial_version=contract.commercial_version and currency=contract.currency and superseded_at is null for share;
  if not found then return null; end if;
  consent_before := least((paid->>'evidenceBefore')::timestamptz,terms.review_before);
  if consent_before<=clock_timestamp() then return null; end if;
  return jsonb_build_object('contractRequestId',contract.request_id,'currency',contract.currency,
    'paidCyclePaymentId',paid->>'paidCyclePaymentId','termsReviewId',terms.id,'termsVersion',terms.terms_version,
    'documentSha256',terms.document_sha256,'consentBefore',consent_before);
end;
$$;

create function teviq_billing_private.record_regional_postpaid_owner_consent(
  p_id uuid,p_brand text,p_actor text,p_contract uuid,p_paid_cycle text,p_terms uuid,p_document_sha256 text,
  p_cap_minor bigint,p_consent_evidence_sha256 text,p_consent_before timestamptz
) returns text language plpgsql volatile set search_path='' as $$
declare
  offer jsonb;
  existing teviq_billing_private.regional_postpaid_owner_consents%rowtype;
  currency text;
  observed_at timestamptz;
begin
  if p_id is null or p_contract is null or p_paid_cycle is null or p_terms is null
    or p_cap_minor is null or p_cap_minor<=0 or p_consent_evidence_sha256 is null
    or p_consent_evidence_sha256 !~ '^[a-f0-9]{64}$' or p_consent_before is null or not isfinite(p_consent_before)
  then return 'consent_unavailable'; end if;
  offer := teviq_billing_private.read_regional_postpaid_consent_offer(p_brand,p_actor);
  if offer is null then return 'consent_unavailable'; end if;
  if (offer->>'contractRequestId',offer->>'paidCyclePaymentId',offer->>'termsReviewId',offer->>'documentSha256')
    is distinct from (p_contract::text,p_paid_cycle,p_terms::text,p_document_sha256)
  then return 'terms_or_cycle_changed'; end if;
  select * into existing from teviq_billing_private.regional_postpaid_owner_consents where id=p_id;
  if found then
    if (existing.brand_id,existing.actor_id,existing.contract_request_id,existing.paid_cycle_payment_id,
        existing.terms_review_id,existing.cap_minor,existing.consent_evidence_sha256,existing.consent_before)
      is distinct from (p_brand,p_actor,p_contract,p_paid_cycle,p_terms,p_cap_minor,p_consent_evidence_sha256,p_consent_before)
    then return 'conflict'; end if;
    return case when existing.revoked_at is not null then 'revoked'
      when existing.consent_before<=clock_timestamp() then 'expired' else 'already_recorded' end;
  end if;
  observed_at := clock_timestamp();
  if p_consent_before<=observed_at or p_consent_before>(offer->>'consentBefore')::timestamptz
  then return 'consent_unavailable'; end if;
  currency := offer->>'currency';
  insert into teviq_billing_private.regional_postpaid_owner_consents
    (id,brand_id,actor_id,contract_request_id,paid_cycle_payment_id,terms_review_id,currency,rate_version,
     rate_amount_minor,rate_token_quantity,cap_minor,consent_evidence_sha256,consented_at,consent_before)
  values(p_id,p_brand,p_actor,p_contract,p_paid_cycle,p_terms,currency,
    case currency when 'INR' then 'credit-recharge-inr-v2' else 'credit-recharge-usd-v1' end,
    case currency when 'INR' then 20000 else 399 end,1000000,p_cap_minor,p_consent_evidence_sha256,observed_at,p_consent_before)
  on conflict do nothing;
  return case when found then 'recorded' else 'conflict' end;
end;
$$;

-- The current workspace owner may revoke earlier consent even after the
-- original contract or paid cycle stops qualifying for new usage.
create function teviq_billing_private.revoke_regional_postpaid_owner_consent(p_id uuid,p_brand text,p_actor text)
returns text language plpgsql volatile set search_path='' as $$
declare
  prior_revocation timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand='teviq'
  then return 'consent_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'consent_unavailable'; end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=p_actor for share;
  if not found then return 'consent_unavailable'; end if;
  select revoked_at into prior_revocation from teviq_billing_private.regional_postpaid_owner_consents
    where id=p_id and brand_id=p_brand for update;
  if not found then return 'consent_unavailable'; end if;
  if prior_revocation is not null then return 'already_revoked'; end if;
  update teviq_billing_private.regional_postpaid_owner_consents
    set revoked_at=clock_timestamp(),revoked_by=p_actor where id=p_id;
  return 'revoked';
end;
$$;

revoke all on function
  teviq_billing_private.record_reviewed_regional_postpaid_terms(uuid,text,text,text,text,text,timestamptz,uuid),
  teviq_billing_private.read_regional_postpaid_consent_offer(text,text),
  teviq_billing_private.record_regional_postpaid_owner_consent(uuid,text,text,uuid,text,uuid,text,bigint,text,timestamptz),
  teviq_billing_private.revoke_regional_postpaid_owner_consent(uuid,text,text)
  from public,anon,authenticated,service_role;
