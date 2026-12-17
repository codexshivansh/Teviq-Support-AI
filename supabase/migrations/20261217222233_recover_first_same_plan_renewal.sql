-- The backend independently reads the bound Razorpay mandate, invoice and
-- captured payment before calling this service-only transaction.
create function public.apply_verified_first_same_plan_renewal(
  p_replacement uuid, p_owner text, p_provider text, p_payment text, p_invoice text,
  p_amount integer, p_currency text, p_start timestamptz, p_end timestamptz,
  p_provider_paid_at timestamptz, p_record_usage boolean
) returns text language plpgsql security invoker set search_path = '' as $$
declare
  replacement public.billing_mandate_replacements%rowtype;
  subscription public.billing_subscriptions%rowtype;
  subscription_for_lock uuid;
begin
  select subscription_id into strict subscription_for_lock
  from public.billing_mandate_replacements where id = p_replacement;
  select * into strict subscription
  from public.billing_subscriptions where id = subscription_for_lock for update;
  select * into strict replacement
  from public.billing_mandate_replacements where id = p_replacement for update;

  if p_owner is null or subscription.owner_user_id is distinct from p_owner
    or replacement.consent_version <> 'renewal-autopay-2026-11-21-v1'
    or replacement.reactivation_checkout_expires_at is not null or replacement.downgrade_plan is not null
    or p_provider is null or replacement.provider_subscription_id is distinct from p_provider
    or replacement.old_provider_subscription_id = p_provider
    or p_start is distinct from replacement.scheduled_start_at
    or p_end is null or p_end <= p_start
    or p_provider_paid_at is null or p_provider_paid_at < p_start or p_provider_paid_at >= p_end
    or p_currency is distinct from subscription.currency
  then raise exception 'renewal_payment_requires_review'; end if;

  if replacement.activated_at is not null and exists (
    select 1 from public.billing_subscription_payments
    where subscription_id = subscription.id and provider_subscription_id = p_provider
      and payment_id = p_payment and invoice_id = p_invoice and amount_paise = p_amount
      and period_start = p_start and period_end = p_end and provider_paid_at = p_provider_paid_at
  ) then return 'already_applied'; end if;

  if replacement.activated_at is not null or replacement.closed_at is not null
    or replacement.cancel_requested_at is not null or p_start > now() or p_end <= now()
    or subscription.provider_subscription_id is distinct from replacement.old_provider_subscription_id
    or subscription.provider_status is distinct from
       (case when replacement.previous_cancelled_at is null then 'completed' else 'cancelled' end)
    or subscription.provider_plan_id is distinct from replacement.provider_plan_id
    or subscription.plan_version is distinct from replacement.plan_version
    or subscription.amount_paise is distinct from p_amount
    or subscription.paid_until is distinct from p_start
    or subscription.cancel_requested_at is distinct from replacement.previous_cancel_requested_at
    or subscription.cancelled_at is distinct from replacement.previous_cancelled_at
    or subscription.review_required or subscription.renewal_charge_review_required
    or subscription.subscription_refund_review_required
    or not exists (
      select 1 from public.billing_subscription_payments
      where subscription_id = subscription.id and period_end = p_start
    )
  then raise exception 'renewal_payment_requires_review'; end if;

  update public.billing_subscriptions
  set provider_subscription_id = p_provider, provider_start_at = p_start, provider_status = 'active',
      cancel_requested_at = null, cancelled_at = null, retry_required = false
  where id = subscription.id;

  if public.apply_verified_subscription_payment(
    subscription.id, p_provider, p_payment, p_invoice, p_amount, p_currency, p_start, p_end, p_provider_paid_at
  ) <> 'paid' then raise exception 'renewal_payment_requires_review'; end if;

  if p_record_usage then perform public.record_subscription_usage_cycle(subscription.id, p_payment); end if;
  update public.billing_mandate_replacements
  set activated_at = now(), provider_status = 'active'
  where id = replacement.id;
  return 'paid';
end
$$;

revoke all on function public.apply_verified_first_same_plan_renewal(
  uuid,text,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean
) from public, anon, authenticated;
grant execute on function public.apply_verified_first_same_plan_renewal(
  uuid,text,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean
) to service_role;
