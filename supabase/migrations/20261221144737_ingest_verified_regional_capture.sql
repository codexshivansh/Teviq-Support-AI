alter table teviq_billing_private.regional_prepaid_capture_receipts
  add column webhook_body_digest text check (webhook_body_digest ~ '^[a-f0-9]{64}$');

-- The service verifies the original signed request before calling this RPC.
-- Bind the receipt to the preexisting order and its original payable amount.
create function public.record_verified_regional_prepaid_capture(
  p_brand text, p_order text, p_payment text, p_currency text, p_total_minor bigint,
  p_event text, p_body_digest text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  issued teviq_billing_private.regional_prepaid_orders%rowtype;
  receipt teviq_billing_private.regional_prepaid_capture_receipts%rowtype;
begin
  if p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,80}$'
    or p_event is null or p_event !~ '^[A-Za-z0-9_-]{1,128}$'
    or p_body_digest is null or p_body_digest !~ '^[a-f0-9]{64}$'
  then return 'capture_mismatch'; end if;

  select * into issued from teviq_billing_private.regional_prepaid_orders
    where provider_order_id = p_order and brand_id = p_brand for update;
  if not found then return 'unmatched'; end if;
  if (issued.currency, issued.total_minor) is distinct from (p_currency, p_total_minor)
  then return 'capture_mismatch'; end if;

  select * into receipt from teviq_billing_private.regional_prepaid_capture_receipts where order_id = issued.id;
  if found then
    -- The header is unsigned. Recognize the same signed body even if its
    -- transport event ID changes, and retain the original receipt.
    if (receipt.provider_payment_id, receipt.webhook_body_digest) is not distinct from (p_payment, p_body_digest)
    then return 'already_recorded'; end if;
    return 'capture_conflict';
  end if;

  insert into teviq_billing_private.regional_prepaid_capture_receipts
    (order_id, provider_payment_id, provider_event_id, webhook_body_digest)
    values (issued.id, p_payment, p_event, p_body_digest)
    on conflict (provider_event_id) do nothing;
  if not found then return 'capture_conflict'; end if;
  return 'recorded';
end;
$$;
revoke all on function public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)
  to service_role;
