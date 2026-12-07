-- Use the same lock order as renewal activation: subscription, then replacement.
create function public.request_subscription_cancellation(p_brand text, p_owner text)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
begin
  select * into s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  if not found then return null; end if;

  if s.cancel_requested_at is null then
    update public.billing_subscriptions set cancel_requested_at = clock_timestamp()
      where id = s.id returning * into s;
  end if;

  update public.billing_mandate_replacements
    set cancel_requested_at = s.cancel_requested_at
    where subscription_id = s.id and activated_at is null
      and closed_at is null and cancel_requested_at is null;

  return to_jsonb(s);
end
$$;

revoke all on function public.request_subscription_cancellation(text,text)
  from public, anon, authenticated;
grant execute on function public.request_subscription_cancellation(text,text) to service_role;
