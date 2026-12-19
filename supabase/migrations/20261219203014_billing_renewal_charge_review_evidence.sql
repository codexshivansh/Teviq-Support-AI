-- Keep the existing renewal-charge fence and record its cause in the same
-- transaction. Older holds retain their state without invented evidence.
create table public.billing_renewal_charge_review_events (
  id uuid primary key default gen_random_uuid(),
  subscription_id uuid not null references public.billing_subscriptions(id),
  current_provider_subscription_id text not null,
  observed_provider_subscription_id text not null,
  replacement_id uuid references public.billing_mandate_replacements(id),
  source text not null,
  reason text not null,
  reported_invoice_id text,
  reported_payment_id text,
  recorded_at timestamptz not null default clock_timestamp(),
  check (
    (source = 'renewal_after_cancellation' and reason = 'charge_after_cancellation' and replacement_id is null)
    or (source in ('subscription_reactivation', 'scheduled_downgrade') and replacement_id is not null
      and reason in ('payment_requires_review', 'invoice_requires_review', 'atomic_application_rejected'))
  ),
  unique nulls not distinct (subscription_id, current_provider_subscription_id, observed_provider_subscription_id,
    replacement_id, source, reason, reported_invoice_id, reported_payment_id)
);
create index billing_renewal_charge_reviews_latest
  on public.billing_renewal_charge_review_events (subscription_id, recorded_at desc, id desc);
create index billing_renewal_charge_reviews_replacement
  on public.billing_renewal_charge_review_events (replacement_id) where replacement_id is not null;
alter table public.billing_renewal_charge_review_events enable row level security;
revoke all on public.billing_renewal_charge_review_events from public, anon, authenticated, service_role;
grant select on public.billing_renewal_charge_review_events to service_role;

create function public.record_billing_renewal_charge_review(
  p_subscription uuid, p_expected_provider text, p_observed_provider text, p_replacement uuid,
  p_source text, p_reason text, p_invoice text, p_payment text
) returns boolean language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
begin
  select * into subscription from public.billing_subscriptions
    where id=p_subscription and provider_subscription_id=p_expected_provider for update;
  if not found then return false; end if;

  if p_source = 'renewal_after_cancellation' then
    if p_observed_provider is distinct from p_expected_provider or p_replacement is not null
      or subscription.cancel_requested_at is null or subscription.cancel_requested_at < subscription.trial_ends_at then
      return false;
    end if;
  else
    perform 1 from public.billing_mandate_replacements
      where id=p_replacement and subscription_id=p_subscription
        and old_provider_subscription_id=p_expected_provider and provider_subscription_id=p_observed_provider
        and ((p_source='subscription_reactivation' and reactivation_checkout_expires_at is not null)
          or (p_source='scheduled_downgrade' and downgrade_plan is not null))
      for share;
    if not found then return false; end if;
  end if;

  insert into public.billing_renewal_charge_review_events
    (subscription_id,current_provider_subscription_id,observed_provider_subscription_id,replacement_id,
      source,reason,reported_invoice_id,reported_payment_id)
  values
    (subscription.id,p_expected_provider,p_observed_provider,p_replacement,p_source,p_reason,
      case when p_invoice ~ '^inv_[A-Za-z0-9_]{1,128}$' then p_invoice end,
      case when p_payment ~ '^pay_[A-Za-z0-9_]{1,128}$' then p_payment end)
  on conflict do nothing;

  if not subscription.renewal_charge_review_required then
    update public.billing_subscriptions set renewal_charge_review_required=true where id=subscription.id;
  end if;
  return true;
end $$;

revoke all on function public.record_billing_renewal_charge_review(uuid,text,text,uuid,text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.record_billing_renewal_charge_review(uuid,text,text,uuid,text,text,text,text)
  to service_role;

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
    perform public.record_billing_renewal_charge_review(
      p_id, p_provider, p_provider, null, 'renewal_after_cancellation', 'charge_after_cancellation', p_invoice, p_payment
    );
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
