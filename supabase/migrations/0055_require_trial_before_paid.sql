-- A missing authorization event must not turn a billed customer into a paid
-- account without the promised 72 usable trial hours.
alter table public.billing_subscriptions
  add constraint billing_paid_requires_full_trial_check check (
    paid_until is null or
    (access_started_at is not null and trial_ends_at - access_started_at >= interval '72 hours')
  );

create function public.guard_paid_without_trial_access()
returns trigger language plpgsql set search_path = public as $$
declare subscription public.billing_subscriptions%rowtype;
begin
  select * into strict subscription from public.billing_subscriptions
    where id = new.subscription_id for update;
  if subscription.access_started_at is null
    or subscription.trial_ends_at - subscription.access_started_at < interval '72 hours' then
    raise exception 'Paid period requires full recorded trial; operator review required';
  end if;
  return new;
end $$;
create trigger guard_paid_without_trial_access_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.guard_paid_without_trial_access();
revoke all on function public.guard_paid_without_trial_access() from public, anon, authenticated;
