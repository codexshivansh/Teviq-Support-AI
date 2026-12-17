-- Keep funded-cycle allocation in the payment transaction. A replay can
-- fill a missing cycle from an earlier deployment without updating counters.
create function public.apply_subscription_payment_with_usage_cycle(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  payment_state text;
begin
  if coalesce(p_provider, '') = '' then
    raise exception 'subscription_mandate_required';
  end if;
  payment_state := public.apply_verified_subscription_payment(
    p_id, p_provider, p_payment, p_invoice, p_amount, p_currency, p_start, p_end, p_provider_paid_at
  );
  if payment_state in ('paid', 'already_applied') then
    perform public.record_subscription_usage_cycle(p_id, p_payment);
  end if;
  return payment_state;
end $$;

revoke all on function public.apply_subscription_payment_with_usage_cycle(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz
) from public, anon, authenticated;
grant execute on function public.apply_subscription_payment_with_usage_cycle(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz
) to service_role;
