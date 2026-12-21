-- Consent, finance and authorization approvals are supplied only by the
-- reviewed operations process. No mandate review is seeded.
create table teviq_billing_private.regional_paid_mandate_reviews (
  id uuid primary key,
  brand_id text not null,
  owner_id text not null,
  provider_subscription_id text not null unique check (provider_subscription_id ~ '^sub_[A-Za-z0-9]{1,120}$'),
  provider_customer_id text not null check (provider_customer_id ~ '^cust_[A-Za-z0-9]{1,120}$'),
  authorization_payment_id text not null unique check (authorization_payment_id ~ '^pay_[A-Za-z0-9]{1,120}$'),
  authorization_order_id text not null check (authorization_order_id ~ '^order_[A-Za-z0-9]{1,120}$'),
  authorization_minor integer not null check (authorization_minor > 0),
  currency text not null,
  tax_minor integer not null check (tax_minor >= 0),
  setup_at timestamptz not null check (isfinite(setup_at)),
  authorized_at timestamptz not null check (authorized_at between setup_at and setup_at + interval '6 hours'),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at > authorized_at),
  withdrawn_at timestamptz check (isfinite(withdrawn_at)),
  consent_reference text not null check (consent_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  authorization_reference text not null check (authorization_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  tax_review_reference text not null check (tax_review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  foreign key (brand_id,currency) references teviq_billing_private.regional_credit_contract_reservations(brand_id,currency)
);

alter table teviq_billing_private.regional_paid_mandates
  add column reviewed_setup_id uuid unique references teviq_billing_private.regional_paid_mandate_reviews(id),
  add column provisioned_by text,
  add constraint regional_paid_mandate_provisioning_audit_pair
    check ((reviewed_setup_id is null) = (provisioned_by is null));

alter table teviq_billing_private.regional_paid_mandate_reviews enable row level security;
revoke all on teviq_billing_private.regional_paid_mandate_reviews from public,anon,authenticated,service_role;

-- Lock current Platform Owner authority, then workspace and business.
-- This helper is reused after provider read-back to check stale evidence.
create function teviq_billing_private.read_current_regional_mandate_review(p_brand text,p_operator text,p_review uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  review teviq_billing_private.regional_paid_mandate_reviews%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  business public.billing_verified_businesses%rowtype;
  plan_expires_at timestamptz;
  net_minor bigint;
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

  select expires_at into plan_expires_at from teviq_billing_private.regional_credit_test_plan_attestations
    where provider_plan_id=contract.provider_plan_id and commercial_version=contract.commercial_version
      and withdrawn_at is null and verified_at<=clock_timestamp() for share;
  now_at := clock_timestamp();
  net_minor := (contract.terms->>'amountMinor')::bigint;
  if not found or plan_expires_at is null or least(plan_expires_at,review.expires_at,review.setup_at+interval '78 hours')<=now_at
    or review.withdrawn_at is not null or review.authorized_at>now_at or net_minor+review.tax_minor>2147483647
  then return jsonb_build_object('status','review_unavailable'); end if;

  return jsonb_build_object('status','ready','review',jsonb_build_object(
    'reviewId',review.id,'businessId',business.id,'ownerId',review.owner_id,'providerSubscriptionId',review.provider_subscription_id,
    'providerCustomerId',review.provider_customer_id,'providerPlanId',contract.provider_plan_id,'commercialVersion',contract.commercial_version,
    'currency',review.currency,'netMinor',net_minor,'taxMinor',review.tax_minor,'totalMinor',net_minor+review.tax_minor,
    'authorizationPaymentId',review.authorization_payment_id,'authorizationOrderId',review.authorization_order_id,
    'authorizationMinor',review.authorization_minor,'setupAt',review.setup_at,'authorizedAt',review.authorized_at,
    'firstDebitAt',review.setup_at+interval '78 hours','expiresAt',least(plan_expires_at,review.expires_at,review.setup_at+interval '78 hours'),
    'consentReference',review.consent_reference,'authorizationReference',review.authorization_reference,'taxReviewReference',review.tax_review_reference
  ));
end;
$$;
revoke all on function teviq_billing_private.read_current_regional_mandate_review(text,text,uuid) from public,anon,authenticated,service_role;

create function public.read_reviewed_regional_mandate_setup(p_brand text,p_operator text,p_review uuid)
returns jsonb language sql security definer set search_path = '' as $$
  select teviq_billing_private.read_current_regional_mandate_review(p_brand,p_operator,p_review);
$$;

create function public.provision_reviewed_regional_paid_mandate(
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
     setup_at,authorized_at,first_debit_at,review_reference,review_required,reviewed_setup_id,provisioned_by)
  values (p_verified_review->>'providerSubscriptionId',p_brand,p_verified_review->>'ownerId',p_verified_review->>'providerPlanId',
    p_verified_review->>'commercialVersion',p_verified_review->>'currency',(p_verified_review->>'netMinor')::integer,
    (p_verified_review->>'taxMinor')::integer,(p_verified_review->>'totalMinor')::integer,
    (p_verified_review->>'setupAt')::timestamptz,(p_verified_review->>'authorizedAt')::timestamptz,
    (p_verified_review->>'firstDebitAt')::timestamptz,p_review::text,false,p_review,p_operator)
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

revoke all on function public.read_reviewed_regional_mandate_setup(text,text,uuid),
 public.provision_reviewed_regional_paid_mandate(text,text,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.read_reviewed_regional_mandate_setup(text,text,uuid),
 public.provision_reviewed_regional_paid_mandate(text,text,uuid,jsonb) to service_role;
