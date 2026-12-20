-- The first scheduled charge needs a provider payment time at or after the
-- agreed trial boundary. Existing ledger replays do not insert another row.
create function public.guard_scheduled_first_subscription_charge_time()
returns trigger language plpgsql set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
begin
  select * into strict subscription
    from public.billing_subscriptions where id = new.subscription_id for update;

  if subscription.paid_until is null
    and subscription.direct_paid_conversion_at is null
    and (new.provider_paid_at is null
      or new.provider_paid_at < subscription.trial_ends_at
      or new.provider_paid_at > clock_timestamp()) then
    raise exception 'scheduled_first_charge_time_requires_review';
  end if;

  return new;
end
$$;

create trigger guard_scheduled_first_subscription_charge_time_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.guard_scheduled_first_subscription_charge_time();

revoke all on function public.guard_scheduled_first_subscription_charge_time()
  from public, anon, authenticated, service_role;
