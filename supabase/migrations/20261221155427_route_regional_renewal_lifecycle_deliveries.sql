-- Match the independently authenticated regional delivery before acknowledging
-- the same lifecycle event at the legacy endpoint. This lookup only reads.
create function public.read_regional_renewal_delivery(
  p_brand text,p_subscription text,p_plan text,p_first_debit timestamptz,
  p_kind text,p_status text,p_at timestamptz,p_digest text
) returns text language plpgsql stable security definer set search_path='' as $$
declare
  mandate teviq_billing_private.regional_paid_mandates%rowtype;
  receipt teviq_billing_private.regional_renewal_receipts%rowtype;
begin
  select * into mandate from teviq_billing_private.regional_paid_mandates
    where provider_subscription_id=p_subscription and brand_id=p_brand;
  if not found then return 'unmatched'; end if;

  if (mandate.provider_plan_id,mandate.first_debit_at) is distinct from (p_plan,p_first_debit)
    or p_kind is null or p_status is null or p_at is null
    or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
    or mandate.review_required or mandate.revoked_at is not null
    or not exists (select from public.brands where id=p_brand and is_active)
    or not exists (select from public.client_workspace_owners
      where brand_id=p_brand and owner_user_id=mandate.owner_id)
    or public.resolve_reviewed_workspace_billing_market(p_brand,mandate.owner_id) is null
    or exists (select from public.billing_subscriptions where provider_subscription_id=p_subscription)
    or exists (select from public.billing_subscription_attempt_archive where provider_subscription_id=p_subscription)
    or exists (select from public.billing_mandate_replacements where provider_subscription_id=p_subscription
      or old_provider_subscription_id=p_subscription)
    or exists (select from public.list_paid_upgrade_mandates(null,p_subscription))
  then return 'routing_conflict'; end if;

  select * into receipt from teviq_billing_private.regional_renewal_receipts where body_digest=p_digest;
  if not found then return 'await_regional_receipt'; end if;
  if (receipt.provider_subscription_id,receipt.provider_plan_id,receipt.first_debit_at,
      receipt.event_kind,receipt.provider_status,receipt.provider_observed_at)
    is distinct from (p_subscription,p_plan,p_first_debit,p_kind,p_status,p_at)
  then return 'routing_conflict'; end if;

  return 'regional_receipt_recorded';
end;
$$;

revoke all on function public.read_regional_renewal_delivery(text,text,text,timestamptz,text,text,timestamptz,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_regional_renewal_delivery(text,text,text,timestamptz,text,text,timestamptz,text)
  to service_role;
