-- Run inside the existing regional funding-lot and allocation rollback fixture.
do $owner_prepaid_balance$
declare
  brand constant text := 'qa-regional-contract-global';
  owner_id constant text := 'user_RegionalContractglobal';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  india_contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a01';
  lot constant uuid := 'fe000000-0000-4000-8000-000000000011';
  unverified constant uuid := 'fe000000-0000-4000-8000-000000000012';
  completed constant uuid := 'fe000000-0000-4000-8000-000000000013';
  unknown constant uuid := 'fe000000-0000-4000-8000-000000000014';
  principal constant bigint := 1253133;
  start_epoch bigint := floor(extract(epoch from clock_timestamp()))-60;
  baseline jsonb;
  india jsonb;
  balance jsonb;
begin
  if has_function_privilege('anon','teviq_billing_private.read_owner_regional_prepaid_balance(text,text,uuid)','execute')
    or has_function_privilege('authenticated','teviq_billing_private.read_owner_regional_prepaid_balance(text,text,uuid)','execute')
    or has_function_privilege('service_role','teviq_billing_private.read_owner_regional_prepaid_balance(text,text,uuid)','execute')
  then raise exception 'Private balance became directly accessible to an application role'; end if;
  baseline := teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,contract);
  if public.read_owner_regional_prepaid_balance(brand,owner_id) is distinct from baseline
    or public.read_owner_regional_prepaid_balance(brand,'user_RegionalContractindia') is not null
    or not has_function_privilege('service_role','public.read_owner_regional_prepaid_balance(text,text)','execute')
    or has_function_privilege('anon','public.read_owner_regional_prepaid_balance(text,text)','execute')
    or has_function_privilege('authenticated','public.read_owner_regional_prepaid_balance(text,text)','execute')
  then raise exception 'Server balance read escaped the contract, current owner or service-only grants'; end if;
  india := teviq_billing_private.read_owner_regional_prepaid_balance(
    'qa-regional-contract-india','user_RegionalContractindia',india_contract);
  if (baseline->>'currency',baseline->>'commercialVersion',baseline->>'usagePriceVersion',baseline->>'contractRequestId')
    is distinct from ('USD','credit-subscription-usd-v1','credit-recharge-usd-v1',contract::text)
    or (india->>'currency',india->>'usagePriceVersion') is distinct from ('INR','credit-recharge-inr-v2')
    or teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,india_contract) is not null
    or teviq_billing_private.read_owner_regional_prepaid_balance(brand,'user_RegionalContractindia',contract) is not null
  then raise exception 'Balance scope crossed the reviewed owner, contract, tariff or currency'; end if;
  if (india->>'heldTokens')::bigint is distinct from 500000
    or (india->>'consumedTokens')::bigint is distinct from 150000
    or (india->>'adjustmentBlockedTokens')::bigint is distinct from 150000
  then raise exception 'Existing INR held and adjusted residual amounts were not distinct: %',india; end if;

  insert into teviq_billing_private.regional_prepaid_orders
    (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
  values (lot,brand,'order_BalanceLotUSD','credit-recharge-usd-v1','USD',principal,500,0,500,'balance-fixture'),
    (unverified,brand,'order_BalanceUnknownUSD','credit-recharge-usd-v1','USD',principal,500,0,500,'balance-fixture');
  insert into teviq_billing_private.regional_prepaid_capture_receipts
    (order_id,provider_payment_id,provider_event_id,webhook_body_digest,provider_payment_created_epoch,provider_event_created_epoch)
  values (lot,'pay_BalanceLot','evt_BalanceLot',repeat('e',64),start_epoch+2,start_epoch+4),
    (unverified,'pay_BalanceUnknown','evt_BalanceUnknown',null,null,null);
  insert into teviq_billing_private.regional_prepaid_checkout_windows
    values (lot,owner_id,'paid',to_timestamp(start_epoch),to_timestamp(start_epoch+10));
  insert into teviq_billing_private.regional_prepaid_credits (order_id,provider_payment_id)
    values (lot,'pay_BalanceLot'),(unverified,'pay_BalanceUnknown');
  insert into public.ai_usage_events (id,brand_id,usage_day,channel,model,reserved_tokens)
    values (completed,brand,current_date,'widget','fixture',100),(unknown,brand,current_date,'widget','fixture',200);

  if teviq_billing_private.lock_regional_prepaid_funding_lot(brand,'USD',lot) is distinct from principal
    or teviq_billing_private.lock_regional_prepaid_funding_lot(brand,'USD',unverified) is not null
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',completed,lot,100) is distinct from 'held'
    or teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',unknown,lot,200) is distinct from 'held'
    or teviq_billing_private.finalize_regional_prepaid_tokens(brand,'USD',completed,lot,60,repeat('9',64)) is distinct from 'settled'
  then raise exception 'The USD signed principal, held and settled fixture failed'; end if;
  update public.ai_usage_events set status='unknown' where id=unknown;
  balance := teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,contract);
  if ((balance->>'postedTokens')::bigint-(baseline->>'postedTokens')::bigint,
      (balance->>'availableTokens')::bigint-(baseline->>'availableTokens')::bigint,
      (balance->>'heldTokens')::bigint-(baseline->>'heldTokens')::bigint,
      (balance->>'consumedTokens')::bigint-(baseline->>'consumedTokens')::bigint,
      (balance->>'reviewBlockedTokens')::bigint-(baseline->>'reviewBlockedTokens')::bigint)
       is distinct from (2*principal,principal-260,200::bigint,60::bigint,principal)
    or jsonb_typeof(balance->'availableTokens') is distinct from 'string'
  then raise exception 'Exact original-currency balance or unresolved hold was lost: %',balance; end if;

  if public.record_signed_regional_prepaid_adjustment(brand,'order_BalanceLotUSD','pay_BalanceLot','USD',500,
      'evt_BalanceAdjustment','refund.processed','rfnd_BalanceLot',1,repeat('e',64)) is distinct from 'recorded'
    or teviq_billing_private.lock_regional_prepaid_funding_lot(brand,'USD',lot) is not null
  then raise exception 'The true signed adjustment did not block the balance lot'; end if;
  balance := teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,contract);
  if balance->>'availableTokens' is distinct from baseline->>'availableTokens'
    or ((balance->>'adjustmentBlockedTokens')::bigint-(baseline->>'adjustmentBlockedTokens')::bigint,
        (balance->>'heldTokens')::bigint-(baseline->>'heldTokens')::bigint,
        (balance->>'consumedTokens')::bigint-(baseline->>'consumedTokens')::bigint)
      is distinct from (principal-260,200::bigint,60::bigint)
  then raise exception 'Adjusted residual was spendable, double-counted, or erased an existing hold: %',balance; end if;

  if teviq_billing_private.finalize_regional_prepaid_tokens(brand,'USD',unknown,lot,100,repeat('a',64)) is distinct from 'settled'
  then raise exception 'An existing hold on the adjusted lot could not settle'; end if;
  balance := teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,contract);
  if balance->>'heldTokens' is distinct from baseline->>'heldTokens'
    or balance->>'availableTokens' is distinct from baseline->>'availableTokens'
    or ((balance->>'adjustmentBlockedTokens')::bigint-(baseline->>'adjustmentBlockedTokens')::bigint,
        (balance->>'consumedTokens')::bigint-(baseline->>'consumedTokens')::bigint)
      is distinct from (principal-160,160::bigint)
  then raise exception 'The posted, held and adjusted amounts did not reconcile after settlement: %',balance; end if;

  update public.client_workspace_owners set owner_user_id='user_RegionalBalanceSuccessor' where brand_id=brand;
  if teviq_billing_private.read_owner_regional_prepaid_balance(brand,owner_id,contract) is not null
    or teviq_billing_private.read_owner_regional_prepaid_balance(brand,'user_RegionalBalanceSuccessor',contract) is not null
  then raise exception 'Ownership transfer retained access to the frozen owner balance'; end if;
end;
$owner_prepaid_balance$;
