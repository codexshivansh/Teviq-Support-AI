-- A durable one-shot claim is never reset by a timeout or an empty provider
-- search. The receipt is the quote UUID. A new quote cannot bypass review of
-- an unresolved claim for this workspace.
create table teviq_billing_private.regional_prepaid_provider_order_claims (
  quote_id uuid primary key references teviq_billing_private.regional_prepaid_quote_acceptances(quote_id),
  brand_id text not null references public.brands(id),
  provider_test_key_id text not null check (provider_test_key_id ~ '^rzp_test_[A-Za-z0-9]{1,80}$'),
  claimed_at timestamptz not null
);
create index regional_prepaid_provider_order_claims_brand_idx
  on teviq_billing_private.regional_prepaid_provider_order_claims(brand_id);
alter table teviq_billing_private.regional_prepaid_provider_order_claims enable row level security;
revoke all on teviq_billing_private.regional_prepaid_provider_order_claims from public, anon, authenticated, service_role;

create function public.claim_regional_prepaid_provider_order(p_brand text, p_actor text, p_id uuid, p_test_key_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_quotes%rowtype;
  accepted teviq_billing_private.regional_prepaid_quote_acceptances%rowtype;
  claim teviq_billing_private.regional_prepaid_provider_order_claims%rowtype;
  current_quote jsonb;
  plan_expires_at timestamptz;
  now_at timestamptz;
begin
  if p_test_key_id is null or p_test_key_id !~ '^rzp_test_[A-Za-z0-9]{1,80}$'
  then return jsonb_build_object('status','provider_review_required'); end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return jsonb_build_object('status','quote_unavailable'); end if;
  perform 1 from public.client_workspace_owners where brand_id=p_brand and owner_user_id=p_actor for share;
  if not found then return jsonb_build_object('status','quote_unavailable'); end if;
  select * into issued from teviq_billing_private.regional_prepaid_quotes
    where id=p_id and brand_id=p_brand and owner_id=p_actor;
  if not found then return jsonb_build_object('status','quote_unavailable'); end if;
  select * into accepted from teviq_billing_private.regional_prepaid_quote_acceptances
    where quote_id=p_id and owner_id=p_actor;
  if not found then return jsonb_build_object('status','consent_required'); end if;

  select * into claim from teviq_billing_private.regional_prepaid_provider_order_claims where quote_id=p_id;
  if found then
    if claim.provider_test_key_id is distinct from p_test_key_id
    then return jsonb_build_object('status','provider_review_required'); end if;
    if exists (select from teviq_billing_private.regional_prepaid_orders where id=p_id and brand_id=p_brand)
    then return jsonb_build_object('status','already_bound'); end if;
    -- Even an expired claim can be searched without issuing another order.
    return jsonb_build_object('status','recover','quote',accepted.accepted_terms,
      'claimedEpoch',floor(extract(epoch from claim.claimed_at)));
  end if;

  current_quote := public.issue_reviewed_regional_prepaid_quote(p_brand,p_actor,p_id,issued.package_version);
  if current_quote->>'status' is distinct from 'quoted' or current_quote->'quote' is distinct from accepted.accepted_terms
  then return jsonb_build_object('status','quote_unavailable'); end if;

  select attestation.expires_at into plan_expires_at
    from teviq_billing_private.regional_credit_contract_reservations contract
    join teviq_billing_private.regional_credit_test_plan_attestations attestation
      on (attestation.provider_plan_id,attestation.commercial_version) =
         (contract.provider_plan_id,contract.commercial_version)
    where contract.brand_id=p_brand and attestation.withdrawn_at is null
      and attestation.verified_at <= clock_timestamp() for share of attestation;
  if not found or plan_expires_at is null or plan_expires_at <= clock_timestamp()
  then return jsonb_build_object('status','provider_review_required'); end if;

  if exists (select from teviq_billing_private.regional_prepaid_orders where id=p_id and brand_id=p_brand)
  then return jsonb_build_object('status','already_bound'); end if;
  if exists (
    select from teviq_billing_private.regional_prepaid_provider_order_claims earlier
    where earlier.brand_id=p_brand and not exists (
      select from teviq_billing_private.regional_prepaid_orders completed where completed.id=earlier.quote_id
    )
  ) then return jsonb_build_object('status','earlier_order_unresolved'); end if;

  now_at := clock_timestamp();
  if least(issued.expires_at,plan_expires_at) <= now_at then return jsonb_build_object('status','quote_unavailable'); end if;
  insert into teviq_billing_private.regional_prepaid_provider_order_claims
    (quote_id,brand_id,provider_test_key_id,claimed_at) values (p_id,p_brand,p_test_key_id,now_at);
  return jsonb_build_object('status','claimed','quote',accepted.accepted_terms,
    'claimedEpoch',floor(extract(epoch from now_at)), 'dispatchBefore',least(issued.expires_at,plan_expires_at));
end;
$$;
revoke all on function public.claim_regional_prepaid_provider_order(text,text,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.claim_regional_prepaid_provider_order(text,text,uuid,text) to service_role;
