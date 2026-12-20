do $$
declare
  tag text := replace(gen_random_uuid()::text, '-', '');
  legacy_digest text := repeat('0',32)||tag;
  charge_digest text := repeat('1',32)||tag;
  provider text := 'sub_QaReceipt'||tag;
  payment text := 'pay_QaReceipt'||tag;
  invoice text := 'inv_QaReceipt'||tag;
begin
  if has_table_privilege('anon','public.billing_subscription_webhook_receipts','SELECT')
    or has_table_privilege('authenticated','public.billing_subscription_webhook_receipts','SELECT')
    or has_table_privilege('authenticated','public.billing_subscription_webhook_receipts','INSERT')
    or has_table_privilege('service_role','public.billing_subscription_webhook_receipts','UPDATE')
  then raise exception 'Unexpected subscription receipt access'; end if;

  set local role service_role;
  insert into public.billing_subscription_webhook_receipts(body_sha256,event_type,provider_subscription_id)
    values(legacy_digest,'subscription.charged',provider);
  insert into public.billing_subscription_webhook_receipts(body_sha256,event_type,provider_subscription_id,
    provider_payment_id,provider_invoice_id)
    values(charge_digest,'subscription.charged',provider,payment,invoice);
  insert into public.billing_subscription_webhook_receipts(body_sha256,event_type,provider_subscription_id,
    provider_payment_id,provider_invoice_id)
    values(charge_digest,'subscription.charged',provider,'pay_Replayed','inv_Replayed')
    on conflict (body_sha256) do nothing;

  if not exists (select 1 from public.billing_subscription_webhook_receipts
     where body_sha256=legacy_digest and provider_payment_id is null and provider_invoice_id is null)
    or not exists (select 1 from public.billing_subscription_webhook_receipts
      where body_sha256=charge_digest and provider_subscription_id=provider
        and provider_payment_id=payment and provider_invoice_id=invoice)
  then raise exception 'Historical or reconciled charge receipt changed'; end if;

  begin
    insert into public.billing_subscription_webhook_receipts(body_sha256,event_type,provider_subscription_id,
      provider_payment_id)
      values(repeat('2',32)||tag,'subscription.charged',provider,payment);
    raise exception 'Partial payment identity accepted';
  exception when check_violation then null;
  end;
  begin
    insert into public.billing_subscription_webhook_receipts(body_sha256,event_type,provider_subscription_id,
      provider_payment_id,provider_invoice_id)
      values(repeat('3',32)||tag,'subscription.authenticated',provider,payment,invoice);
    raise exception 'An authorization receipt accepted recurring charge identity';
  exception when check_violation then null;
  end;
  reset role;
end $$;
