-- Permit the new INR purchase tariff alongside original INR and USD lots.
-- No package, quote, order, usage-cap rule or payment record is created or repriced.
alter table teviq_billing_private.regional_prepaid_packages
  add constraint regional_prepaid_packages_tariff_check check (
    (price_version = 'credit-recharge-inr-v2' and currency = 'INR' and net_minor >= 10000
      and net_minor = round(credit_tokens::numeric * 20000 / 1000000))
    or (price_version = 'credit-recharge-inr-v3' and currency = 'INR' and net_minor >= 10000
      and net_minor = round(credit_tokens::numeric * 19900 / 1000000))
    or (price_version = 'credit-recharge-usd-v1' and currency = 'USD' and net_minor >= 500
      and net_minor = round(credit_tokens::numeric * 399 / 1000000))
  ),
  drop constraint regional_prepaid_packages_check4;

alter table teviq_billing_private.regional_prepaid_orders
  add constraint regional_prepaid_orders_tariff_check check (
    (price_version = 'credit-recharge-inr-v2' and currency = 'INR'
      and net_minor = round(credit_tokens::numeric * 20000 / 1000000))
    or (price_version = 'credit-recharge-inr-v3' and currency = 'INR'
      and net_minor = round(credit_tokens::numeric * 19900 / 1000000))
    or (price_version = 'credit-recharge-usd-v1' and currency = 'USD'
      and net_minor = round(credit_tokens::numeric * 399 / 1000000))
  ),
  drop constraint regional_prepaid_orders_check1;

create or replace function public.issue_reviewed_regional_prepaid_quote(p_brand text, p_actor text, p_id uuid, p_package text)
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

  -- Replays retain their frozen terms. Only the current INR tariff may issue a new quote.
  if package.currency = 'INR' and package.price_version <> 'credit-recharge-inr-v3'
  then return jsonb_build_object('status', 'package_unavailable'); end if;

  deadline := least(package.expires_at, now_at + interval '10 minutes');
  insert into teviq_billing_private.regional_prepaid_quotes (id,brand_id,owner_id,package_version,currency,terms,review_reference,quoted_at,expires_at)
    values (p_id,p_brand,p_actor,p_package,package.currency,snapshot,package.review_reference,now_at,deadline) on conflict (id) do nothing;
  if not found then return jsonb_build_object('status', 'quote_conflict'); end if;
  if deadline <= clock_timestamp() then raise exception 'regional_quote_deadline_passed'; end if;
  return jsonb_build_object('status', 'quoted', 'quote', snapshot || jsonb_build_object('expiresAt', deadline));
end;
$$;

create or replace function teviq_billing_private.read_owner_regional_prepaid_balance(
  p_brand text,p_actor text,p_contract uuid
) returns jsonb language plpgsql stable set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  usage_price_version text;
  balance jsonb;
begin
  select reservation.* into contract
    from teviq_billing_private.regional_credit_contract_reservations reservation
    join teviq_billing_private.workspace_billing_country_bindings binding
      on (binding.brand_id,binding.workspace_owner_id,binding.business_id,binding.country_code,binding.policy_version,binding.currency)
      = (reservation.brand_id,reservation.workspace_owner_id,reservation.business_id,reservation.country_code,
         reservation.policy_version,reservation.currency)
    where reservation.brand_id=p_brand and reservation.workspace_owner_id=p_actor and reservation.request_id=p_contract
      and public.resolve_reviewed_workspace_billing_market(p_brand,p_actor) is not null;
  if not found then return null; end if;
  usage_price_version := case
    when (contract.commercial_version,contract.currency)=('credit-subscription-inr-v2','INR') then 'credit-recharge-inr-v2'
    when (contract.commercial_version,contract.currency)=('credit-subscription-usd-v1','USD') then 'credit-recharge-usd-v1'
  end;
  if usage_price_version is null then return null; end if;

  with lots as (
    select issued.price_version,issued.credit_tokens,usage.held,usage.consumed,
      issued.credit_tokens::numeric-usage.held-usage.consumed as remaining,
      exists (select from teviq_billing_private.regional_prepaid_adjustments adjustment
        where adjustment.order_id=issued.id) as adjusted,
      -- This proof matches lock_regional_prepaid_funding_lot.
      exists (
        select from teviq_billing_private.regional_prepaid_capture_receipts receipt
        join teviq_billing_private.regional_prepaid_checkout_windows checkout_window on checkout_window.order_id=receipt.order_id
        where receipt.order_id=issued.id and receipt.provider_payment_id=credit.provider_payment_id
          and receipt.webhook_body_digest is not null
          and receipt.provider_payment_created_epoch>=ceil(extract(epoch from checkout_window.authorized_at))
          and receipt.provider_event_created_epoch>=receipt.provider_payment_created_epoch
          and receipt.provider_event_created_epoch+1<=extract(epoch from checkout_window.checkout_before)
          and receipt.provider_event_created_epoch<=floor(extract(epoch from receipt.received_at))
      ) as timely
    from teviq_billing_private.regional_prepaid_orders issued
    join teviq_billing_private.regional_prepaid_credits credit on credit.order_id=issued.id
    cross join lateral (
      select coalesce(sum(allocation.held_tokens) filter(where allocation.finalized_at is null),0) as held,
        coalesce(sum(allocation.effective_actual_tokens) filter(where allocation.finalized_at is not null),0) as consumed
      from teviq_billing_private.effective_regional_prepaid_allocations allocation where allocation.order_id=issued.id
    ) usage
    where issued.brand_id=p_brand and issued.currency=contract.currency
  )
  -- The cap's usage rate is unchanged. Purchases at either approved INR
  -- tariff contribute their original token principal to the same balance.
  select case when coalesce(bool_or(remaining<0 or (
    price_version<>usage_price_version and (contract.currency,price_version) is distinct from ('INR','credit-recharge-inr-v3')
  )),false) then null else
    jsonb_build_object(
      'contractRequestId',contract.request_id,'commercialVersion',contract.commercial_version,
      'currency',contract.currency,'usagePriceVersion',usage_price_version,
      'postedTokens',coalesce(sum(credit_tokens),0)::text,
      'availableTokens',coalesce(sum(remaining) filter(where not adjusted and timely),0)::text,
      'heldTokens',coalesce(sum(held),0)::text,
      'consumedTokens',coalesce(sum(consumed),0)::text,
      'adjustmentBlockedTokens',coalesce(sum(remaining) filter(where adjusted),0)::text,
      'reviewBlockedTokens',coalesce(sum(remaining) filter(where not adjusted and not timely),0)::text
    ) end into balance from lots;
  return balance;
end;
$$;
