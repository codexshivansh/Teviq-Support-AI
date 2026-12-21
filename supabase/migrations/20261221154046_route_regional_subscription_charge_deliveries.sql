-- This read never creates a receipt or posts a cycle. Legacy delivery can
-- acknowledge only after the regional endpoint has saved the signed charge.
create function public.read_regional_subscription_charge_delivery(
  p_brand text,p_subscription text,p_plan text,p_payment text,p_invoice text,p_currency text,p_total_minor integer
) returns text language plpgsql stable security definer set search_path = '' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  receipt teviq_billing_private.regional_subscription_charge_receipts%rowtype;
begin
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand;
  if not found then return 'unmatched'; end if;

  if (mandate.provider_plan_id,mandate.currency,mandate.total_minor)
      is distinct from (p_plan,p_currency,p_total_minor)
    or p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]{1,120}$'
    or p_invoice is null or p_invoice !~ '^inv_[A-Za-z0-9]{1,120}$'
    or exists (select from public.billing_subscriptions where provider_subscription_id=p_subscription)
    or exists (select from public.billing_subscription_attempt_archive where provider_subscription_id=p_subscription)
    or exists (select from public.billing_mandate_replacements where provider_subscription_id=p_subscription
       or old_provider_subscription_id=p_subscription)
  then return 'routing_conflict'; end if;

  select * into receipt from teviq_billing_private.regional_subscription_charge_receipts where payment_id=p_payment;
  if not found then
    if exists (select from teviq_billing_private.regional_subscription_charge_receipts where invoice_id=p_invoice)
    then return 'routing_conflict'; end if;
    return 'await_regional_receipt';
  end if;
  if (receipt.provider_subscription_id,receipt.invoice_id,receipt.currency,receipt.total_minor)
    is distinct from (p_subscription,p_invoice,p_currency,p_total_minor)
  then return 'routing_conflict'; end if;
  return 'regional_receipt_recorded';
end;
$$;

revoke all on function public.read_regional_subscription_charge_delivery(text,text,text,text,text,text,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.read_regional_subscription_charge_delivery(text,text,text,text,text,text,integer)
  to service_role;
