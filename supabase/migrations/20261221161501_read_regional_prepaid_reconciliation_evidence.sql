-- Server-only rehearsal input. The public route exposes only a sanitized verdict.
-- This projection cannot authorize an order, change evidence, or post a credit.
create function public.read_regional_prepaid_reconciliation_evidence(
  p_brand text, p_operator text, p_quote uuid, p_test_key_id text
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
      where order_id=issued.id or provider_payment_id=captured.provider_payment_id);
  if not found then return jsonb_build_object('status','review_unavailable'); end if;
  return jsonb_build_object('status','ready','evidence',evidence);
end;
$$;

revoke all on function public.read_regional_prepaid_reconciliation_evidence(text,text,uuid,text)
  from public, anon, authenticated, service_role;
grant execute on function public.read_regional_prepaid_reconciliation_evidence(text,text,uuid,text) to service_role;
