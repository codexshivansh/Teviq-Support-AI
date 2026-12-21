-- Preserve the read-only queue projection and use the same evidence tuple for
-- operator posting. Only an identical already-posted payment can be replayed.
create function teviq_billing_private.regional_prepaid_reconciliation_snapshot(
  p_brand text, p_operator text, p_quote uuid, p_test_key_id text, p_allow_exact_replay boolean
) returns jsonb language plpgsql stable security definer set search_path = '' set timezone = 'UTC' as $$
declare
  evidence jsonb;
begin
  if public.platform_team_role(p_operator) is distinct from 'platform_owner'
  then return jsonb_build_object('status','operator_unavailable'); end if;
  if p_brand is null or p_brand = '' or p_brand = 'teviq' or p_quote is null
    or p_test_key_id is null or p_test_key_id !~ '^rzp_test_[A-Za-z0-9]{1,80}$'
  then return jsonb_build_object('status','review_unavailable'); end if;

  select jsonb_build_object(
    'quote',jsonb_build_object(
      'workspaceId',issued.brand_id,'rechargeId',issued.id,'providerOrderId',issued.provider_order_id,
      'market',case issued.currency when 'INR' then 'india' when 'USD' then 'international' end,
      'priceVersion',issued.price_version,'currency',issued.currency,'totalMinor',issued.total_minor
    ),
    'receipt',jsonb_build_object(
      'providerPaymentId',captured.provider_payment_id,'paymentCreatedEpoch',captured.provider_payment_created_epoch,
      'eventId',captured.provider_event_id,'eventCreatedEpoch',captured.provider_event_created_epoch,
      'bodyDigest',captured.webhook_body_digest,'receivedAt',captured.received_at
    ),
    'ownerId',quote.owner_id,'authorizedAt',authorized.authorized_at,'checkoutBefore',authorized.checkout_before
  ) into evidence
  from teviq_billing_private.regional_prepaid_orders issued
  join public.brands brand on brand.id=issued.brand_id and brand.is_active
  join teviq_billing_private.regional_prepaid_quotes quote
    on quote.id=issued.id and quote.brand_id=issued.brand_id and quote.currency=issued.currency
  join public.client_workspace_owners owner on owner.brand_id=issued.brand_id and owner.owner_user_id=quote.owner_id
  join teviq_billing_private.regional_prepaid_quote_acceptances accepted
    on accepted.quote_id=quote.id and accepted.owner_id=quote.owner_id
    and accepted.accepted_terms=(quote.terms||jsonb_build_object('expiresAt',quote.expires_at))
  join teviq_billing_private.regional_prepaid_provider_order_claims claim
    on claim.quote_id=issued.id and claim.brand_id=issued.brand_id and claim.provider_test_key_id=p_test_key_id
  join teviq_billing_private.regional_prepaid_checkout_windows authorized
    on authorized.order_id=issued.id and authorized.owner_id=quote.owner_id
  join teviq_billing_private.regional_prepaid_capture_receipts captured
    on captured.order_id=issued.id and captured.webhook_body_digest is not null
  where issued.id=p_quote and issued.brand_id=p_brand
    and quote.quoted_at <= accepted.accepted_at and accepted.accepted_at <= claim.claimed_at
    and claim.claimed_at <= authorized.authorized_at and authorized.checkout_before <= quote.expires_at
    and (quote.terms->>'priceVersion',quote.terms->'totalMinor',quote.terms->'creditTokens',
      quote.terms->'netMinor',quote.terms->'taxMinor',quote.review_reference)
      = (issued.price_version,to_jsonb(issued.total_minor),to_jsonb(issued.credit_tokens),
        to_jsonb(issued.net_minor),to_jsonb(issued.tax_minor),issued.quote_evidence_reference)
    and captured.provider_payment_created_epoch >= ceil(extract(epoch from authorized.authorized_at))
    and captured.provider_event_created_epoch >= captured.provider_payment_created_epoch
    and captured.provider_event_created_epoch + 1 <= extract(epoch from authorized.checkout_before)
    and captured.provider_event_created_epoch <= floor(extract(epoch from captured.received_at))
    and not exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id=issued.id)
    and not exists (select from teviq_billing_private.regional_prepaid_credits
      where (order_id=issued.id or provider_payment_id=captured.provider_payment_id)
        and not (p_allow_exact_replay and (order_id,provider_payment_id)=(issued.id,captured.provider_payment_id)))
    and (not p_allow_exact_replay or exists (
      select from teviq_billing_private.regional_credit_contract_reservations contract
      join teviq_billing_private.regional_credit_test_plan_attestations plan
        on (plan.provider_plan_id,plan.commercial_version)=(contract.provider_plan_id,contract.commercial_version)
      where (contract.brand_id,contract.workspace_owner_id,contract.currency)
        =(issued.brand_id,quote.owner_id,issued.currency)
        and plan.withdrawn_at is null and plan.verified_at<=authorized.authorized_at
        and plan.expires_at>=authorized.checkout_before
    ))
    and (not p_allow_exact_replay or exists (
      select from teviq_billing_private.regional_prepaid_packages package
      where package.package_version=quote.package_version and package.withdrawn_at is null
        and package.effective_at<=quote.quoted_at and package.expires_at>=authorized.checkout_before
    ));
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  return jsonb_build_object('status','ready','evidence',evidence);
end;
$$;

revoke all on function teviq_billing_private.regional_prepaid_reconciliation_snapshot(text,text,uuid,text,boolean)
  from public, anon, authenticated, service_role;

create or replace function public.read_regional_prepaid_reconciliation_evidence(
  p_brand text, p_operator text, p_quote uuid, p_test_key_id text
) returns jsonb language sql stable security definer set search_path = '' as $$
  select teviq_billing_private.regional_prepaid_reconciliation_snapshot(p_brand,p_operator,p_quote,p_test_key_id,false);
$$;

create function public.read_regional_prepaid_operator_posting_evidence(
  p_brand text, p_operator text, p_quote uuid, p_test_key_id text
) returns jsonb language sql stable security definer set search_path = '' as $$
  select teviq_billing_private.regional_prepaid_reconciliation_snapshot(p_brand,p_operator,p_quote,p_test_key_id,true);
$$;

create function public.post_reviewed_regional_prepaid_capture(
  p_brand text, p_operator text, p_quote uuid, p_test_key_id text, p_evidence jsonb
) returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  verified jsonb;
begin
  -- Take a new snapshot after each potentially blocking lock.
  if current_setting('transaction_isolation') <> 'read committed'
    or p_brand is null or p_brand='' or p_brand='teviq' or p_quote is null
    or p_test_key_id is null or p_test_key_id !~ '^rzp_test_[A-Za-z0-9]{1,80}$'
    or jsonb_typeof(p_evidence) is distinct from 'object'
  then return 'review_unavailable'; end if;

  perform 1 from public.platform_team_members
    where user_id=p_operator and status='active' and role='platform_owner'
      and verified_at<=clock_timestamp() for share;
  if not found then return 'operator_unavailable'; end if;

  -- Follow the workspace -> owner -> approved terms -> order lock order.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'review_unavailable'; end if;
  perform 1 from public.client_workspace_owners owner
    join teviq_billing_private.regional_prepaid_quotes quote
      on quote.brand_id=owner.brand_id and quote.owner_id=owner.owner_user_id
    where owner.brand_id=p_brand and quote.id=p_quote for share of owner,quote;
  if not found then return 'review_unavailable'; end if;
  perform 1 from teviq_billing_private.regional_prepaid_quotes quote
    join teviq_billing_private.regional_prepaid_packages package on package.package_version=quote.package_version
    where quote.id=p_quote and quote.brand_id=p_brand and package.withdrawn_at is null for share of package;
  if not found then return 'review_unavailable'; end if;
  perform 1 from teviq_billing_private.regional_credit_contract_reservations contract
    join teviq_billing_private.regional_credit_test_plan_attestations plan
      on (plan.provider_plan_id,plan.commercial_version)=(contract.provider_plan_id,contract.commercial_version)
    where contract.brand_id=p_brand and plan.withdrawn_at is null for share of contract,plan;
  if not found then return 'review_unavailable'; end if;

  perform 1 from teviq_billing_private.regional_prepaid_orders where id=p_quote and brand_id=p_brand for update;
  if not found then return 'review_unavailable'; end if;
  -- The signed capture and adjustment writers serialize on this same order.
  perform 1 from teviq_billing_private.regional_prepaid_provider_order_claims claim
    join teviq_billing_private.regional_prepaid_quote_acceptances accepted on accepted.quote_id=claim.quote_id
    join teviq_billing_private.regional_prepaid_checkout_windows authorized on authorized.order_id=claim.quote_id
    join teviq_billing_private.regional_prepaid_capture_receipts captured on captured.order_id=claim.quote_id
    where claim.quote_id=p_quote and claim.brand_id=p_brand and claim.provider_test_key_id=p_test_key_id
    for share of claim,accepted,authorized,captured;
  if not found then return 'review_unavailable'; end if;

  verified := teviq_billing_private.regional_prepaid_reconciliation_snapshot(p_brand,p_operator,p_quote,p_test_key_id,true);
  if verified->>'status' is distinct from 'ready' then return coalesce(verified->>'status','review_unavailable'); end if;
  if verified->'evidence' is distinct from p_evidence then return 'review_mismatch'; end if;

  return public.post_verified_regional_prepaid_capture(
    p_quote,p_brand,verified->'evidence'->'quote'->>'providerOrderId',
    verified->'evidence'->'receipt'->>'providerPaymentId',verified->'evidence'->'quote'->>'priceVersion',
    verified->'evidence'->'quote'->>'currency',(verified->'evidence'->'quote'->>'totalMinor')::bigint
  );
end;
$$;

revoke all on function public.read_regional_prepaid_operator_posting_evidence(text,text,uuid,text),
  public.post_reviewed_regional_prepaid_capture(text,text,uuid,text,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.read_regional_prepaid_operator_posting_evidence(text,text,uuid,text),
  public.post_reviewed_regional_prepaid_capture(text,text,uuid,text,jsonb) to service_role;
