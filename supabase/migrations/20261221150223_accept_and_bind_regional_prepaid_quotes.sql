create table teviq_billing_private.regional_prepaid_quote_acceptances (
  quote_id uuid primary key references teviq_billing_private.regional_prepaid_quotes(id),
  owner_id text not null,
  consent_version text not null check (consent_version = 'regional-prepaid-v1'),
  accepted_terms jsonb not null check (jsonb_typeof(accepted_terms) = 'object'),
  accepted_at timestamptz not null
);
alter table teviq_billing_private.regional_prepaid_quote_acceptances enable row level security;
revoke all on teviq_billing_private.regional_prepaid_quote_acceptances from public, anon, authenticated, service_role;

create function public.accept_reviewed_regional_prepaid_quote(
  p_brand text, p_actor text, p_id uuid, p_consent text, p_terms jsonb
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_quotes%rowtype;
  current_quote jsonb;
  accepted teviq_billing_private.regional_prepaid_quote_acceptances%rowtype;
  now_at timestamptz;
begin
  if p_consent is distinct from 'regional-prepaid-v1' or jsonb_typeof(p_terms) is distinct from 'object'
  then return 'consent_mismatch'; end if;

  select * into issued from teviq_billing_private.regional_prepaid_quotes
    where id = p_id and brand_id = p_brand and owner_id = p_actor;
  if not found then return 'quote_unavailable'; end if;

  -- Reuse issuance's owner, country, package and deadline checks. The existing
  -- immutable quote makes this path read-only and it holds the workspace lock.
  current_quote := public.issue_reviewed_regional_prepaid_quote(p_brand,p_actor,p_id,issued.package_version);
  if current_quote->>'status' is distinct from 'quoted' then return 'quote_unavailable'; end if;
  if current_quote->'quote' is distinct from p_terms then return 'consent_mismatch'; end if;

  select * into accepted from teviq_billing_private.regional_prepaid_quote_acceptances where quote_id = p_id;
  if found then
    if (accepted.owner_id, accepted.consent_version, accepted.accepted_terms) is distinct from (p_actor,p_consent,p_terms)
    then return 'consent_mismatch'; end if;
    return 'already_accepted';
  end if;

  now_at := clock_timestamp();
  if issued.expires_at <= now_at then return 'quote_unavailable'; end if;
  insert into teviq_billing_private.regional_prepaid_quote_acceptances
    (quote_id,owner_id,consent_version,accepted_terms,accepted_at) values (p_id,p_actor,p_consent,p_terms,now_at);
  return 'accepted';
end;
$$;

-- Only exact independently read Test Mode orders enter through this function.
-- Binding here is not permission to show Checkout or issue a payment.
create function public.bind_reviewed_regional_prepaid_order(
  p_brand text, p_actor text, p_id uuid, p_provider_order text, p_currency text,
  p_price_version text, p_total_minor bigint, p_created_epoch bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_quotes%rowtype;
  current_quote jsonb;
  accepted teviq_billing_private.regional_prepaid_quote_acceptances%rowtype;
  bound teviq_billing_private.regional_prepaid_orders%rowtype;
  plan_expires_at timestamptz;
begin
  if p_provider_order is null or p_provider_order !~ '^order_[A-Za-z0-9]{1,80}$' or p_created_epoch is null
  then return 'provider_order_mismatch'; end if;
  select * into issued from teviq_billing_private.regional_prepaid_quotes
    where id = p_id and brand_id = p_brand and owner_id = p_actor;
  if not found then return 'quote_unavailable'; end if;

  current_quote := public.issue_reviewed_regional_prepaid_quote(p_brand,p_actor,p_id,issued.package_version);
  if current_quote->>'status' is distinct from 'quoted' then return 'quote_unavailable'; end if;
  select * into accepted from teviq_billing_private.regional_prepaid_quote_acceptances
    where quote_id = p_id and owner_id = p_actor;
  if not found or accepted.accepted_terms is distinct from current_quote->'quote' then return 'consent_required'; end if;

  if (p_currency, p_price_version, p_total_minor) is distinct from
    (issued.currency, issued.terms->>'priceVersion', (issued.terms->>'totalMinor')::bigint)
    or p_created_epoch < floor(extract(epoch from accepted.accepted_at))
    or p_created_epoch > floor(extract(epoch from clock_timestamp()))
  then return 'provider_order_mismatch'; end if;

  select attestation.expires_at into plan_expires_at
    from teviq_billing_private.regional_credit_contract_reservations contract
    join teviq_billing_private.regional_credit_test_plan_attestations attestation
      on (attestation.provider_plan_id,attestation.commercial_version) =
         (contract.provider_plan_id,contract.commercial_version)
    where contract.brand_id=p_brand and attestation.withdrawn_at is null
      and attestation.verified_at <= clock_timestamp() for share of attestation;
  if not found or plan_expires_at is null or plan_expires_at <= clock_timestamp()
  then return 'provider_review_required'; end if;

  select * into bound from teviq_billing_private.regional_prepaid_orders where id = p_id;
  if found then
    if (bound.brand_id,bound.provider_order_id,bound.currency,bound.price_version,bound.total_minor,
        bound.credit_tokens,bound.net_minor,bound.tax_minor,bound.quote_evidence_reference)
      is distinct from (p_brand,p_provider_order,p_currency,p_price_version,p_total_minor,
        (issued.terms->>'creditTokens')::bigint,(issued.terms->>'netMinor')::bigint,
        (issued.terms->>'taxMinor')::bigint,issued.review_reference)
    then return 'provider_order_conflict'; end if;
    return 'already_bound';
  end if;

  if exists (select from public.billing_orders where provider_order_id = p_provider_order)
    or exists (select from public.ai_wallet_recharges where provider_order_id = p_provider_order)
  then return 'provider_order_conflict'; end if;
  insert into teviq_billing_private.regional_prepaid_orders
    (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
  values (p_id,p_brand,p_provider_order,p_price_version,p_currency,(issued.terms->>'creditTokens')::bigint,
    (issued.terms->>'netMinor')::bigint,(issued.terms->>'taxMinor')::bigint,p_total_minor,issued.review_reference)
  on conflict do nothing;
  if not found then return 'provider_order_conflict'; end if;
  if least(issued.expires_at,plan_expires_at) <= clock_timestamp() then raise exception 'regional_order_binding_deadline_passed'; end if;
  return 'bound';
end;
$$;

revoke all on function public.accept_reviewed_regional_prepaid_quote(text,text,uuid,text,jsonb),
  public.bind_reviewed_regional_prepaid_order(text,text,uuid,text,text,text,bigint,bigint)
  from public, anon, authenticated, service_role;
grant execute on function public.accept_reviewed_regional_prepaid_quote(text,text,uuid,text,jsonb),
  public.bind_reviewed_regional_prepaid_order(text,text,uuid,text,text,text,bigint,bigint)
  to service_role;
