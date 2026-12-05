alter table public.billing_mandate_replacements
  add column cancel_requested_at timestamptz;
alter table public.billing_mandate_replacements
  add column last_checked_at timestamptz;

create or replace function public.activate_renewal_mandate(p_replacement uuid)
returns void language plpgsql security definer set search_path=public as $$
declare r public.billing_mandate_replacements%rowtype;
declare s public.billing_subscriptions%rowtype;
declare v_subscription_id uuid;
begin
  select subscription_id into strict v_subscription_id from public.billing_mandate_replacements where id=p_replacement;
  select * into strict s from public.billing_subscriptions where id=v_subscription_id for update;
  select * into strict r from public.billing_mandate_replacements where id=p_replacement for update;
  if r.activated_at is not null then return; end if;
  if r.closed_at is not null or r.cancel_requested_at is not null
    or r.provider_subscription_id is null or r.provider_status <> 'authenticated'
    or s.provider_subscription_id <> r.old_provider_subscription_id
    or s.provider_status <> 'completed' or s.provider_plan_id <> r.provider_plan_id
    or s.plan_version <> r.plan_version or s.paid_until <> r.scheduled_start_at
    or s.paid_until <= now() or s.review_required or s.cancel_requested_at is not null
    or s.cancelled_at is not null
  then raise exception 'Renewal mandate cannot activate'; end if;
  update public.billing_subscriptions
    set provider_subscription_id=r.provider_subscription_id,
        provider_start_at=r.scheduled_start_at,
        provider_status='authenticated'
  where id=s.id;
  update public.billing_mandate_replacements set activated_at=now() where id=r.id;
end $$;
