alter table public.billing_subscriptions add column direct_paid_conversion_at timestamptz;

-- A used trial has no previous paid-through date. Its pending purchase still
-- needs a verified anchor before the replacement can become the current mandate.
alter table public.billing_mandate_replacements drop constraint billing_replacement_has_verified_anchor;
alter table public.billing_mandate_replacements
  add constraint billing_replacement_has_verified_anchor check (
    (scheduled_start_at is not null or
      (reactivation_checkout_expires_at is not null and activated_at is null))
    and (previous_paid_until is null or reactivation_checkout_expires_at is not null)
  );

create or replace function public.create_expired_subscription_reactivation(
  p_id uuid, p_replacement uuid, p_provider text, p_status text, p_paid_until timestamptz,
  p_cancel_requested_at timestamptz, p_cancelled_at timestamptz, p_consent text
) returns void language plpgsql security invoker set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if s.provider_subscription_id is distinct from p_provider or s.provider_status is distinct from p_status
     or s.paid_until is distinct from p_paid_until or s.paid_until > now()
     or (s.paid_until is null and (
       s.access_started_at is null or s.direct_paid_conversion_at is not null or
       (s.cancelled_at is null and least(s.trial_ends_at,s.access_started_at+interval '72 hours') > now())
     ))
     or s.cancel_requested_at is distinct from p_cancel_requested_at
     or s.cancelled_at is distinct from p_cancelled_at
     or s.review_required or s.renewal_charge_review_required
     or not (
       (s.provider_status = 'completed' and s.cancel_requested_at is null)
       or (s.provider_status = 'cancelled' and s.cancelled_at is not null)
     ) or coalesce(p_consent, '') = ''
  then raise exception 'reactivation_not_ready'; end if;
  insert into public.billing_mandate_replacements(
    id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
    consent_version, previous_cancel_requested_at, previous_cancelled_at,
    previous_paid_until, reactivation_checkout_expires_at
  ) values (
    p_replacement, s.id, s.provider_subscription_id, s.provider_plan_id, s.plan_version,
    p_consent, s.cancel_requested_at, s.cancelled_at, s.paid_until,
    date_trunc('second', now()) + interval '1 hour'
  );
end
$$;

create or replace function public.apply_verified_subscription_payment(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  previous public.billing_subscription_payments%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if p_provider is not null and s.provider_subscription_id is distinct from p_provider then
    raise exception 'subscription_mandate_changed';
  end if;
  if s.review_required then raise exception 'Billing review required'; end if;
  if p_amount is distinct from s.amount_paise or p_currency is distinct from s.currency
     or p_start is null or p_end is null or p_start < coalesce(s.direct_paid_conversion_at,s.trial_ends_at) or p_end <= p_start
     or coalesce(p_payment, '') = '' or coalesce(p_invoice, '') = ''
     or p_provider_paid_at <= 'epoch'::timestamptz or p_provider_paid_at > clock_timestamp() then
    raise exception 'Invalid invoice';
  end if;

  select * into previous from public.billing_subscription_payments where payment_id = p_payment;
  if found then
    if previous.subscription_id <> p_id or previous.invoice_id <> p_invoice
       or previous.provider_subscription_id is distinct from s.provider_subscription_id
       or previous.period_start <> p_start or previous.period_end <> p_end
       or previous.amount_paise <> p_amount then
      raise exception 'Payment reused or invoice evidence changed';
    end if;
    return 'already_applied';
  end if;

  begin
    insert into public.billing_subscription_payments(
      payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_paid_at
    ) values (p_payment, p_invoice, p_id, p_start, p_end, p_amount, p_provider_paid_at);
  exception when raise_exception then
    if p_provider is null or sqlerrm <> 'renewal_charge_after_cancellation_requires_review' then
      raise;
    end if;
    update public.billing_subscriptions set renewal_charge_review_required = true where id = p_id;
    return 'renewal_review_required';
  end;
  update public.billing_subscriptions set paid_until = greatest(paid_until, p_end) where id = p_id;
  insert into public.ai_trial_limits(
    brand_id, enabled, access_mode, no_cap, starts_at, ends_at, max_calls_per_day, max_tokens_per_day
  ) values (s.brand_id, true, 'paid', false, p_start, p_end, s.max_calls_per_day, s.max_tokens_per_day)
  on conflict (brand_id) do update set enabled = true, access_mode = 'paid', no_cap = false,
    starts_at = least(ai_trial_limits.starts_at, excluded.starts_at),
    ends_at = greatest(ai_trial_limits.ends_at, excluded.ends_at),
    max_calls_per_day = excluded.max_calls_per_day, max_tokens_per_day = excluded.max_tokens_per_day;
  return 'paid';
end
$$;

create or replace function public.apply_expired_subscription_reactivation(
  p_replacement uuid, p_provider text, p_provider_start timestamptz,
  p_payment text, p_invoice text, p_amount integer, p_currency text,
  p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz,
  p_record_usage boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare
  r public.billing_mandate_replacements%rowtype;
  s public.billing_subscriptions%rowtype;
  target_subscription uuid;
  result text;
begin
  select subscription_id into strict target_subscription from public.billing_mandate_replacements where id = p_replacement;
  select * into strict s from public.billing_subscriptions where id = target_subscription for update;
  select * into strict r from public.billing_mandate_replacements where id = p_replacement for update;
  if r.activated_at is not null and r.provider_subscription_id = p_provider and exists (
    select 1 from public.billing_subscription_payments
    where subscription_id = s.id and provider_subscription_id = p_provider and payment_id = p_payment
      and invoice_id = p_invoice and period_start = p_start and period_end = p_end and amount_paise = p_amount
  ) then return; end if;
  if r.reactivation_checkout_expires_at is null or r.activated_at is not null or r.closed_at is not null
     or r.cancel_requested_at is not null or r.provider_subscription_id is distinct from p_provider
     or p_provider is null or s.provider_subscription_id is distinct from r.old_provider_subscription_id
     or s.paid_until is distinct from r.previous_paid_until or s.review_required or s.renewal_charge_review_required
     or s.provider_status not in ('cancelled','completed')
     or s.cancel_requested_at is distinct from r.previous_cancel_requested_at
     or s.cancelled_at is distinct from r.previous_cancelled_at
     or s.provider_plan_id <> coalesce(r.previous_provider_plan_id,r.provider_plan_id)
     or s.plan_version <> coalesce(r.previous_plan_version,r.plan_version)
     or s.amount_paise <> coalesce(r.previous_amount_paise,s.amount_paise)
     or p_provider_start is null or p_provider_start < date_trunc('second',r.created_at)
     or p_provider_start >= r.reactivation_checkout_expires_at
     or p_start is distinct from p_provider_start or p_start < r.previous_paid_until or p_start > now()
     or (r.previous_paid_until is null and (s.access_started_at is null or p_start <= s.access_started_at))
     or p_end is null or p_end <= now() or p_provider_paid_at is null
     or p_provider_paid_at < p_provider_start
  then raise exception 'reactivation_payment_requires_review'; end if;

  -- Move the continuity boundary only inside the same transaction that inserts
  -- the new verified payment. Any failure rolls back the mandate and entitlement.
  update public.billing_subscriptions
     set provider_subscription_id = p_provider, provider_start_at = p_provider_start,
         provider_status = 'active', paid_until = p_start,
         retry_required = false,
         direct_paid_conversion_at = case when r.previous_paid_until is null
                                          then p_start else s.direct_paid_conversion_at end,
         plan_version = r.plan_version, provider_plan_id = r.provider_plan_id,
         amount_paise = coalesce((r.reactivation_plan->>'amount_paise')::integer,s.amount_paise),
         currency = coalesce(r.reactivation_plan->>'currency',s.currency),
         features = coalesce(r.reactivation_plan->'features',s.features),
         max_calls_per_day = coalesce((r.reactivation_plan->>'max_calls_per_day')::integer,s.max_calls_per_day),
         max_tokens_per_day = coalesce((r.reactivation_plan->>'max_tokens_per_day')::integer,s.max_tokens_per_day),
         cancel_requested_at = null, cancelled_at = null
   where id = s.id;
  result := public.apply_verified_subscription_payment(
    s.id,p_provider,p_payment,p_invoice,p_amount,p_currency,p_start,p_end,p_provider_paid_at
  );
  if result <> 'paid' then raise exception 'reactivation_payment_requires_review'; end if;
  update public.ai_trial_limits set starts_at = p_start where brand_id = s.brand_id;
  if r.previous_paid_until is null then
    update public.ai_usage_cycles set period_end = p_start
      where subscription_id = s.id and cycle_kind = 'trial' and period_end > p_start;
  end if;
  if p_record_usage then perform public.record_subscription_usage_cycle(s.id,p_payment); end if;
  update public.billing_mandate_replacements
     set scheduled_start_at = p_provider_start, activated_at = now(), provider_status = 'active'
   where id = r.id;
end
$$;
