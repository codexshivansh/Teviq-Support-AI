-- Scheduler attempts and verified provider observations have different
-- lifecycles. Do not backfill evidence from the shared scheduler timestamp.
create table public.billing_renewal_observations (
  subscription_id uuid not null references public.billing_subscriptions(id),
  paid_until timestamptz not null check (isfinite(paid_until)),
  provider_subscription_id text not null check (provider_subscription_id ~ '^sub_[A-Za-z0-9]+$'),
  provider_status text not null check (provider_status in ('created','authenticated','active','pending','halted','paused','cancelled','expired','completed')),
  observed_at timestamptz not null check (isfinite(observed_at) and observed_at >= paid_until),
  primary key (subscription_id, paid_until, provider_subscription_id)
);
alter table public.billing_renewal_observations enable row level security;
revoke all on public.billing_renewal_observations from public, anon, authenticated, service_role;
grant select on public.billing_renewal_observations to service_role;

create function public.record_billing_renewal_observation(
  p_subscription uuid, p_provider text, p_paid_until timestamptz, p_status text, p_observed_at timestamptz
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_paid_until is null or p_observed_at is null or not isfinite(p_paid_until) or not isfinite(p_observed_at)
    or p_observed_at < p_paid_until or p_observed_at > clock_timestamp()
    or p_status is null or p_status not in ('created','authenticated','active','pending','halted','paused','cancelled','expired','completed')
  then return false; end if;

  perform 1 from public.billing_subscriptions
    where id = p_subscription and provider_subscription_id = p_provider
      and paid_until = p_paid_until and provider_status = p_status
    for update;
  if not found then return false; end if;

  insert into public.billing_renewal_observations(subscription_id,paid_until,provider_subscription_id,provider_status,observed_at)
  values(p_subscription,p_paid_until,p_provider,p_status,p_observed_at)
  on conflict (subscription_id,paid_until,provider_subscription_id) do update
    set provider_status = excluded.provider_status, observed_at = excluded.observed_at
    where public.billing_renewal_observations.observed_at < excluded.observed_at;
  return found;
end;
$$;
revoke all on function public.record_billing_renewal_observation(uuid,text,timestamptz,text,timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_billing_renewal_observation(uuid,text,timestamptz,text,timestamptz)
  to service_role;

create or replace function public.billing_grace_eligible(p_brand text,p_channel text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into s from public.billing_subscriptions where brand_id = p_brand;
  if not found or s.paid_until is null or s.access_started_at is null or s.review_required
    or s.renewal_charge_review_required or s.subscription_refund_review_required
    or now() < s.paid_until or now() >= s.paid_until + interval '48 hours'
    or not (s.features ? p_channel)
  then return false; end if;

  return exists (
    select 1 from public.ai_usage_cycles c
    where c.brand_id = p_brand and c.subscription_id = s.id and c.cycle_kind = 'paid'
      and c.period_end = s.paid_until and c.source_payment_id is not null
      and (
        (s.cancel_requested_at is null and s.cancelled_at is null
          and s.provider_status in ('pending','halted') and exists (
            select 1 from public.billing_renewal_observations o
            where o.subscription_id = s.id and o.paid_until = s.paid_until
              and o.provider_subscription_id = s.provider_subscription_id
              and o.provider_status = s.provider_status
          ))
        or
        exists (
          select 1 from public.billing_mandate_replacements r
          where r.subscription_id = s.id and r.downgrade_plan is not null
            and r.old_provider_subscription_id = s.provider_subscription_id
            and r.provider_subscription_id is not null
            and r.downgrade_owner_user_id = s.owner_user_id and r.downgrade_predecessor_payment_id = c.source_payment_id
            and r.previous_plan_version = s.plan_version and r.previous_provider_plan_id = s.provider_plan_id
            and r.previous_amount_paise = s.amount_paise and r.previous_provider_start_at = s.provider_start_at
            and r.scheduled_start_at = s.paid_until and r.activated_at is null and r.closed_at is null
            and r.cancel_requested_at is null and r.previous_cancel_requested_at is not distinct from s.cancel_requested_at
            and r.previous_cancelled_at is not distinct from s.cancelled_at
            and s.provider_status = case when r.previous_cancelled_at is null then 'completed' else 'cancelled' end
            and r.provider_status in ('pending','halted') and r.downgrade_observed_at >= s.paid_until
            and r.downgrade_failed_invoice_id is not null
        )
      )
  );
end;
$$;
