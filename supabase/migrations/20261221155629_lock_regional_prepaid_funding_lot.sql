-- A future combined funding transaction may use this lock after it has
-- established the workspace's access, cap and funding policy. The result is
-- the lot's original token principal. Allocation and settlement are separate.
create function teviq_billing_private.lock_regional_prepaid_funding_lot(
  p_brand text, p_currency text, p_order uuid
) returns bigint
language plpgsql volatile
set search_path = ''
as $$
declare
  tokens bigint;
begin
  -- Under a fixed snapshot an adjustment committed during a lock wait could
  -- be invisible. Call only from a read-committed transaction.
  if current_setting('transaction_isolation') <> 'read committed' or p_brand = 'teviq'
  then return null; end if;

  -- Capture posting and signed adjustment ingestion use this same order lock.
  select issued.credit_tokens into tokens
  from teviq_billing_private.regional_prepaid_orders issued
  where issued.id=p_order and issued.brand_id=p_brand and issued.currency=p_currency
  for update;
  if not found then return null; end if;

  -- Read evidence in a new statement after obtaining the lock. Requiring the
  -- exact signed payment and its complete timing proof also fences old credits
  -- posted before the checkout window requirement was introduced.
  if exists (select from teviq_billing_private.regional_prepaid_adjustments where order_id=p_order)
    or not exists (
      select from teviq_billing_private.regional_prepaid_credits credit
      join teviq_billing_private.regional_prepaid_capture_receipts receipt
        on receipt.order_id=credit.order_id and receipt.provider_payment_id=credit.provider_payment_id
      join teviq_billing_private.regional_prepaid_checkout_windows checkout_window
        on checkout_window.order_id=receipt.order_id
      where credit.order_id=p_order and receipt.webhook_body_digest is not null
        and receipt.provider_payment_created_epoch>=ceil(extract(epoch from checkout_window.authorized_at))
        and receipt.provider_event_created_epoch>=receipt.provider_payment_created_epoch
        and receipt.provider_event_created_epoch+1<=extract(epoch from checkout_window.checkout_before)
        and receipt.provider_event_created_epoch<=floor(extract(epoch from receipt.received_at))
    )
  then return null; end if;

  return tokens;
end;
$$;

revoke all on function teviq_billing_private.lock_regional_prepaid_funding_lot(text,text,uuid)
  from public, anon, authenticated, service_role;
