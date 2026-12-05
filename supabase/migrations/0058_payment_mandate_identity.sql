-- Keep each verified payment linked to the provider mandate that produced it,
-- even after a future plan change replaces the current mandate.
alter table public.billing_subscription_payments
  add column provider_subscription_id text;
update public.billing_subscription_payments p
set provider_subscription_id = s.provider_subscription_id
from public.billing_subscriptions s
where p.subscription_id = s.id;
alter table public.billing_subscription_payments
  alter column provider_subscription_id set not null;

create function public.stamp_payment_mandate_identity()
returns trigger language plpgsql set search_path = public as $$
declare current_provider_id text;
begin
  select provider_subscription_id into strict current_provider_id
    from public.billing_subscriptions where id = new.subscription_id for update;
  if current_provider_id is null then raise exception 'Payment has no linked mandate'; end if;
  new.provider_subscription_id := current_provider_id;
  return new;
end $$;
create trigger stamp_payment_mandate_identity_before_insert
before insert on public.billing_subscription_payments
for each row execute function public.stamp_payment_mandate_identity();
revoke all on function public.stamp_payment_mandate_identity() from public, anon, authenticated;
