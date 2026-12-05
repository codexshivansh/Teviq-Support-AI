-- A recurring charge must never silently grant paid AI access when the
-- customer requested cancellation before the first scheduled charge.
-- Row locks serialize cancellation and invoice application either way.
create function public.guard_cancelled_trial_payment()
returns trigger language plpgsql set search_path = public as $$
declare subscription public.billing_subscriptions%rowtype;
begin
  select * into strict subscription from public.billing_subscriptions
    where id = new.subscription_id for update;
  if subscription.cancel_requested_at is not null
    and subscription.cancel_requested_at < subscription.trial_ends_at then
    raise exception 'Payment after trial cancellation requires review';
  end if;
  return new;
end $$;
create trigger guard_cancelled_trial_payment_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.guard_cancelled_trial_payment();

-- If a charge won the row lock first, a subsequent pre-deadline cancellation
-- still blocks channel access until an operator resolves the money movement.
create function public.flag_paid_trial_cancellation()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.cancel_requested_at is not null
    and new.cancel_requested_at < new.trial_ends_at
    and new.paid_until is not null then
    new.review_required := true;
  end if;
  return new;
end $$;
create trigger flag_paid_trial_cancellation_before_update
before update of cancel_requested_at on public.billing_subscriptions
for each row execute function public.flag_paid_trial_cancellation();

revoke all on function public.guard_cancelled_trial_payment(), public.flag_paid_trial_cancellation()
  from public, anon, authenticated;
