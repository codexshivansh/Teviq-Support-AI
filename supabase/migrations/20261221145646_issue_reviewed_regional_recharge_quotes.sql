-- Package amounts and tax treatment require separate market and finance approval.
-- No package or tax policy is seeded and the service cannot author either.
create table teviq_billing_private.regional_prepaid_packages (
  package_version text primary key check (package_version ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'),
  country_code text not null,
  policy_version text not null,
  currency text not null,
  price_version text not null,
  credit_tokens bigint not null check (credit_tokens between 1 and 9007199254740991),
  net_minor bigint not null check (net_minor > 0),
  tax_bps integer not null check (tax_bps between 0 and 10000),
  tax_minor bigint not null check (tax_minor = round(net_minor::numeric * tax_bps / 10000)),
  total_minor bigint not null check (total_minor <= 9007199254740991 and total_minor = net_minor::numeric + tax_minor),
  review_reference text not null check (review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  effective_at timestamptz not null check (isfinite(effective_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and expires_at > effective_at),
  withdrawn_at timestamptz check (isfinite(withdrawn_at) and withdrawn_at >= effective_at),
  foreign key (country_code, policy_version, currency)
    references teviq_billing_private.billing_country_policies(country_code, policy_version, currency),
  check (
    (price_version = 'credit-recharge-inr-v2' and currency = 'INR' and net_minor >= 10000
      and net_minor = round(credit_tokens::numeric * 20000 / 1000000))
    or (price_version = 'credit-recharge-usd-v1' and currency = 'USD' and net_minor >= 500
      and net_minor = round(credit_tokens::numeric * 399 / 1000000))
  )
);

create table teviq_billing_private.regional_prepaid_quotes (
  id uuid primary key,
  brand_id text not null,
  owner_id text not null,
  package_version text not null references teviq_billing_private.regional_prepaid_packages(package_version),
  currency text not null,
  terms jsonb not null check (jsonb_typeof(terms) = 'object'),
  review_reference text not null,
  quoted_at timestamptz not null,
  expires_at timestamptz not null check (expires_at > quoted_at),
  foreign key (brand_id, currency)
    references teviq_billing_private.regional_credit_contract_reservations(brand_id, currency)
);

alter table teviq_billing_private.regional_prepaid_packages enable row level security;
alter table teviq_billing_private.regional_prepaid_quotes enable row level security;
revoke all on teviq_billing_private.regional_prepaid_packages, teviq_billing_private.regional_prepaid_quotes
  from public, anon, authenticated, service_role;

create function public.issue_reviewed_regional_prepaid_quote(p_brand text, p_actor text, p_id uuid, p_package text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  package teviq_billing_private.regional_prepaid_packages%rowtype;
  existing teviq_billing_private.regional_prepaid_quotes%rowtype;
  now_at timestamptz;
  deadline timestamptz;
  snapshot jsonb;
begin
  if p_id is null or p_package is null or p_package !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$'
    or p_brand is null or p_brand = 'teviq' or p_actor is null
  then return jsonb_build_object('status', 'invalid_input'); end if;

  -- Match the contract reservation's lock order and repeat the current owner
  -- and country checks inside the write transaction.
  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found then return jsonb_build_object('status', 'workspace_unavailable'); end if;
  perform 1 from public.client_workspace_owners where brand_id = p_brand and owner_user_id = p_actor for share;
  if not found then return jsonb_build_object('status', 'workspace_unavailable'); end if;

  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id = p_brand and workspace_owner_id = p_actor for share;
  if not found then return jsonb_build_object('status', 'workspace_unavailable'); end if;
  perform 1 from teviq_billing_private.workspace_billing_country_bindings
    where brand_id = p_brand and workspace_owner_id = p_actor and
      (business_id, country_code, policy_version, currency) =
      (contract.business_id, contract.country_code, contract.policy_version, contract.currency) for share;
  if not found then return jsonb_build_object('status', 'workspace_unavailable'); end if;
  perform 1 from teviq_billing_private.billing_country_policies
    where (country_code, policy_version, currency) = (contract.country_code, contract.policy_version, contract.currency)
      and retired_at is null for share;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand, p_actor) is null
  then return jsonb_build_object('status', 'workspace_unavailable'); end if;

  select * into package from teviq_billing_private.regional_prepaid_packages where package_version = p_package
    and (country_code, policy_version, currency) = (contract.country_code, contract.policy_version, contract.currency) for share;
  now_at := clock_timestamp();
  if not found or package.withdrawn_at is not null or package.effective_at > now_at or package.expires_at <= now_at
  then return jsonb_build_object('status', 'package_unavailable'); end if;

  snapshot := jsonb_build_object(
    'packageVersion', package.package_version, 'priceVersion', package.price_version, 'currency', package.currency,
    'creditTokens', package.credit_tokens, 'netMinor', package.net_minor, 'taxBasisPoints', package.tax_bps,
    'taxMinor', package.tax_minor, 'totalMinor', package.total_minor, 'quoteId', p_id
  );
  select * into existing from teviq_billing_private.regional_prepaid_quotes where id = p_id;
  if found then
    if (existing.brand_id, existing.owner_id, existing.terms, existing.review_reference)
      is distinct from (p_brand, p_actor, snapshot, package.review_reference)
    then return jsonb_build_object('status', 'quote_conflict'); end if;
    if existing.expires_at <= now_at then return jsonb_build_object('status', 'quote_expired'); end if;
    return jsonb_build_object('status', 'quoted', 'quote', existing.terms || jsonb_build_object('expiresAt', existing.expires_at));
  end if;

  deadline := least(package.expires_at, now_at + interval '10 minutes');
  insert into teviq_billing_private.regional_prepaid_quotes (id,brand_id,owner_id,package_version,currency,terms,review_reference,quoted_at,expires_at)
    values (p_id,p_brand,p_actor,p_package,package.currency,snapshot,package.review_reference,now_at,deadline) on conflict (id) do nothing;
  if not found then return jsonb_build_object('status', 'quote_conflict'); end if;
  if deadline <= clock_timestamp() then raise exception 'regional_quote_deadline_passed'; end if;
  return jsonb_build_object('status', 'quoted', 'quote', snapshot || jsonb_build_object('expiresAt', deadline));
end;
$$;
revoke all on function public.issue_reviewed_regional_prepaid_quote(text,text,uuid,text) from public, anon, authenticated, service_role;
grant execute on function public.issue_reviewed_regional_prepaid_quote(text,text,uuid,text) to service_role;
