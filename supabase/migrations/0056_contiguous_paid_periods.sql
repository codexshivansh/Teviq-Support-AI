-- A later invoice cannot fill an unpaid gap between verified service periods.
-- The application sorts invoices by period start before calling the payment RPC.
create function public.guard_contiguous_paid_period()
returns trigger language plpgsql set search_path = public as $$
declare subscription public.billing_subscriptions%rowtype;
declare expected_start timestamptz;
begin
  select * into strict subscription from public.billing_subscriptions
    where id = new.subscription_id for update;
  expected_start := coalesce(subscription.paid_until, subscription.trial_ends_at);
  if new.period_start <> expected_start or new.period_end <= expected_start then
    raise exception 'Paid periods must be contiguous; operator review required';
  end if;
  return new;
end $$;
create trigger guard_contiguous_paid_period_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.guard_contiguous_paid_period();
revoke all on function public.guard_contiguous_paid_period() from public, anon, authenticated;
