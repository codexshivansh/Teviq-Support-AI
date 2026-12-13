alter table public.billing_mandate_replacements
  add column downgrade_observed_at timestamptz,
  add column downgrade_failed_invoice_id text,
  add constraint billing_downgrade_failed_invoice_requires_observation check (
    downgrade_failed_invoice_id is null or
    (downgrade_plan is not null and downgrade_observed_at >= scheduled_start_at
      and downgrade_observed_at is not null
      and downgrade_failed_invoice_id ~ '^inv_[A-Za-z0-9]+$')
  );

-- Only successful provider read-backs may record evidence. Scheduler attempt
-- timestamps do not prove a failure and cannot enable prepaid grace.
create function public.observe_downgrade_provider_state(
  p_replacement uuid, p_provider text, p_status text, p_observed_at timestamptz,
  p_failed_invoice text, p_close boolean
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_provider is null or p_observed_at is null or p_observed_at > clock_timestamp()
    or p_status is null or p_status not in ('created','authenticated','active','pending','halted','cancelled','expired','completed')
    or p_close is null or (p_close and p_status not in ('cancelled','expired'))
    or (p_failed_invoice is not null and p_status not in ('pending','halted'))
  then raise exception 'invalid_downgrade_provider_observation'; end if;

  update public.billing_mandate_replacements r
    set provider_status = p_status, downgrade_observed_at = p_observed_at,
      downgrade_failed_invoice_id = p_failed_invoice,
      closed_at = case when p_close then now() else null end
    where r.id = p_replacement and r.provider_subscription_id = p_provider
      and r.downgrade_plan is not null and r.activated_at is null and r.closed_at is null
      and p_observed_at >= r.created_at
      and (r.downgrade_observed_at is null or r.downgrade_observed_at < p_observed_at
        or (p_close and r.downgrade_observed_at = p_observed_at and r.provider_status = p_status))
      and (p_failed_invoice is null or r.cancel_requested_at is null);
  return found;
end;
$$;

revoke all on function public.observe_downgrade_provider_state(uuid,text,text,timestamptz,text,boolean)
  from public, anon, authenticated;
grant execute on function public.observe_downgrade_provider_state(uuid,text,text,timestamptz,text,boolean) to service_role;

create or replace function public.billing_grace_eligible(p_brand text,p_channel text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into s from public.billing_subscriptions where brand_id = p_brand;
  if not found or s.paid_until is null or s.access_started_at is null or s.review_required
    or now() < s.paid_until or now() >= s.paid_until + interval '48 hours'
    or not (s.features ? p_channel)
  then return false; end if;

  return exists (
    select 1 from public.ai_usage_cycles c
    where c.brand_id = p_brand and c.subscription_id = s.id and c.cycle_kind = 'paid'
      and c.period_end = s.paid_until and c.source_payment_id is not null
      and (
        (s.cancel_requested_at is null and s.cancelled_at is null
          and s.provider_status in ('pending','halted') and s.last_checked_at >= s.paid_until)
        or
        (not s.renewal_charge_review_required and not s.subscription_refund_review_required and exists (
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
        ))
      )
  );
end;
$$;
