-- Provider invoice and payment lookups can outlive the observation that started them.
create function public.apply_observed_scheduled_subscription_downgrade(
  p_replacement uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz,
  p_record_usage boolean, p_expected_observed_at timestamptz
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  replacement public.billing_mandate_replacements%rowtype;
  subscription_for_lock uuid;
begin
  select subscription_id into strict subscription_for_lock
    from public.billing_mandate_replacements where id = p_replacement;
  perform 1 from public.billing_subscriptions where id = subscription_for_lock for update;
  select * into strict replacement
    from public.billing_mandate_replacements where id = p_replacement for update;

  -- Let the current observation reconcile the capture. An already applied
  -- capture still goes through the existing exact-payment replay check.
  if replacement.activated_at is null and (
    p_expected_observed_at is null
    or replacement.downgrade_observed_at is distinct from p_expected_observed_at
    or replacement.provider_status is distinct from 'active'
  ) then return false; end if;

  perform public.apply_scheduled_subscription_downgrade(
    p_replacement, p_provider, p_payment, p_invoice, p_amount, p_currency,
    p_start, p_end, p_provider_paid_at, p_record_usage
  );
  return true;
end;
$$;

revoke all on function public.apply_observed_scheduled_subscription_downgrade(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean,timestamptz
) from public, anon, authenticated, service_role;
grant execute on function public.apply_observed_scheduled_subscription_downgrade(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean,timestamptz
) to service_role;
