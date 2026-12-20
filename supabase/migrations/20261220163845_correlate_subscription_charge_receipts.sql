alter table public.billing_subscription_webhook_receipts
  add column provider_payment_id text,
  add column provider_invoice_id text,
  add constraint subscription_charge_receipt_payment_pair check (
    (provider_payment_id is null and provider_invoice_id is null)
    or (
      event_type = 'subscription.charged'
      and provider_payment_id is not null
      and provider_invoice_id is not null
      and provider_payment_id ~ '^pay_[A-Za-z0-9]{1,124}$'
      and provider_invoice_id ~ '^inv_[A-Za-z0-9]{1,124}$'
    )
  );

create index billing_subscription_webhook_receipts_charge_lookup_idx
  on public.billing_subscription_webhook_receipts (provider_subscription_id, provider_payment_id, provider_invoice_id)
  where provider_payment_id is not null;
