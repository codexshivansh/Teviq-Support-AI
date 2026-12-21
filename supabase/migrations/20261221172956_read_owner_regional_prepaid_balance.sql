-- Show one owner and contract's original regional token accounting using a
-- single read snapshot. Available principal follows the funding lot proof,
-- without taking its order locks in a read-only transaction.
create function teviq_billing_private.read_owner_regional_prepaid_balance(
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
        coalesce(sum(allocation.actual_tokens) filter(where allocation.finalized_at is not null),0) as consumed
      from teviq_billing_private.regional_prepaid_allocations allocation where allocation.order_id=issued.id
    ) usage
    where issued.brand_id=p_brand and issued.currency=contract.currency
  )
  select case when coalesce(bool_or(remaining<0 or price_version<>usage_price_version),false) then null else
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

revoke all on function teviq_billing_private.read_owner_regional_prepaid_balance(text,text,uuid)
  from public,anon,authenticated,service_role;
