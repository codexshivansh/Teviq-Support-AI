-- Lock the subscription before using evidence from outside the database.
-- Keep the original RPCs available during the staged application rollout.
create function public.start_subscription_trial_for_mandate(p_id uuid, p_provider text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions
    where id = p_id and provider_subscription_id = p_provider for update;
  if not found then raise exception 'subscription_mandate_changed'; end if;
  perform public.start_subscription_trial(p_id);
end
$$;

create function public.apply_subscription_payment_for_mandate(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz
)
returns text language plpgsql security invoker set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions
    where id = p_id and provider_subscription_id = p_provider for update;
  if not found then raise exception 'subscription_mandate_changed'; end if;
  return public.apply_subscription_payment(p_id, p_payment, p_invoice, p_amount, p_currency, p_start, p_end);
end
$$;

revoke all on function public.start_subscription_trial_for_mandate(uuid,text),
  public.apply_subscription_payment_for_mandate(uuid,text,text,text,integer,text,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.start_subscription_trial_for_mandate(uuid,text),
  public.apply_subscription_payment_for_mandate(uuid,text,text,text,integer,text,timestamptz,timestamptz)
  to service_role;
