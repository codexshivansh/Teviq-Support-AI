-- Keep the first verified failure in the current sequence of failed observations.
-- Rechecks after the cutoff must not erase proof captured during the grace window.
alter table public.billing_renewal_observations
  add column failure_observed_since timestamptz,
  add constraint billing_renewal_failure_observation_bounds check (
    failure_observed_since is null or (provider_status in ('pending', 'halted')
      and failure_observed_since >= paid_until and failure_observed_since <= observed_at)
  );

alter table public.billing_mandate_replacements
  add column downgrade_failure_observed_since timestamptz,
  add constraint billing_downgrade_failure_observation_bounds check (
    downgrade_failure_observed_since is null or (downgrade_failed_invoice_id is not null
      and downgrade_failure_observed_since >= scheduled_start_at
      and downgrade_failure_observed_since <= downgrade_observed_at)
  );

create or replace function public.record_billing_renewal_observation(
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

  insert into public.billing_renewal_observations(subscription_id,paid_until,provider_subscription_id,provider_status,observed_at,failure_observed_since)
  values(p_subscription,p_paid_until,p_provider,p_status,p_observed_at,
    case when p_status in ('pending', 'halted') then p_observed_at end)
  on conflict (subscription_id,paid_until,provider_subscription_id) do update
    set provider_status = excluded.provider_status, observed_at = excluded.observed_at,
      failure_observed_since = case when excluded.failure_observed_since is not null then coalesce(
        billing_renewal_observations.failure_observed_since,
        case when billing_renewal_observations.provider_status in ('pending', 'halted')
          then billing_renewal_observations.observed_at end,
        excluded.failure_observed_since
      ) end
    where public.billing_renewal_observations.observed_at < excluded.observed_at;
  return found;
end;
$$;
create or replace function public.observe_downgrade_provider_state(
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
      downgrade_failure_observed_since = case when p_failed_invoice is not null then coalesce(
        case when r.downgrade_failed_invoice_id = p_failed_invoice
          then coalesce(r.downgrade_failure_observed_since, r.downgrade_observed_at) end,
        p_observed_at
      ) end,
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

-- Both active grace and the retention preview use the same provider evidence.
-- Retention evaluates the past boundary without granting current entitlement.
create function public.billing_verified_grace_evidence(p_brand text, p_channel text)
returns table (anchor timestamptz, first_verified_failure timestamptz, replacement_id uuid)
language sql stable security definer set search_path = '' as $$
  with paid_cycle as (
    select s.*, c.source_payment_id
    from public.billing_subscriptions s
    join public.ai_usage_cycles c on c.brand_id = s.brand_id and c.subscription_id = s.id
      and c.cycle_kind = 'paid' and c.period_end = s.paid_until and c.source_payment_id is not null
    where s.brand_id = p_brand and s.access_started_at is not null
      and not (s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required)
      and (s.features ? p_channel
        or (p_channel is null and s.features ?| array['widget','whatsapp','instagram']))
  )
  select s.paid_until, coalesce(o.failure_observed_since, o.observed_at), null::uuid
  from paid_cycle s
  join public.billing_renewal_observations o on o.subscription_id = s.id and o.paid_until = s.paid_until
    and o.provider_subscription_id = s.provider_subscription_id and o.provider_status = s.provider_status
  where s.cancel_requested_at is null and s.cancelled_at is null and s.provider_status in ('pending','halted')
  union all
  select s.paid_until, coalesce(r.downgrade_failure_observed_since, r.downgrade_observed_at), r.id
  from paid_cycle s
  join public.billing_mandate_replacements r on r.subscription_id = s.id and r.downgrade_plan is not null
    and r.old_provider_subscription_id = s.provider_subscription_id
    and r.provider_subscription_id is not null
    and r.downgrade_owner_user_id = s.owner_user_id and r.downgrade_predecessor_payment_id = s.source_payment_id
    and r.previous_plan_version = s.plan_version and r.previous_provider_plan_id = s.provider_plan_id
    and r.previous_amount_paise = s.amount_paise and r.previous_provider_start_at = s.provider_start_at
    and r.scheduled_start_at = s.paid_until and r.activated_at is null and r.closed_at is null
    and r.cancel_requested_at is null and r.previous_cancel_requested_at is not distinct from s.cancel_requested_at
    and r.previous_cancelled_at is not distinct from s.cancelled_at
  where s.provider_status = case when r.previous_cancelled_at is null then 'completed' else 'cancelled' end
    and r.provider_status in ('pending','halted') and r.downgrade_observed_at >= s.paid_until
    and r.downgrade_failed_invoice_id is not null;
$$;

revoke all on function public.billing_verified_grace_evidence(text,text) from public, anon, authenticated, service_role;

create or replace function public.billing_grace_eligible(p_brand text,p_channel text)
returns boolean language sql security definer set search_path = '' as $$
  select p_channel is not null and exists (
    select 1 from public.billing_verified_grace_evidence(p_brand,p_channel) e
    where now() >= e.anchor and now() < e.anchor + interval '48 hours'
  );
$$;

create or replace function public.workspace_retention_preview(p_brand text, p_owner text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  trial_end timestamptz;
  access_end timestamptz;
  retain_until timestamptz;
  grace_end timestamptz;
  failed_replacement uuid;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner;
  if not found or (subscription.access_started_at is null and subscription.paid_until is null) then return null; end if;
  if subscription.review_required or subscription.renewal_charge_review_required or subscription.subscription_refund_review_required then
    return jsonb_build_object('status', 'needs_review');
  end if;

  if subscription.paid_until is null then
    select ends_at into trial_end from public.ai_trial_limits
      where brand_id = p_brand and access_mode = 'trial' and starts_at = subscription.access_started_at;
    if not found or trial_end is null then return jsonb_build_object('status', 'needs_review'); end if;
    access_end := least(trial_end, subscription.cancel_requested_at, subscription.cancelled_at);
    if now() < access_end then return null; end if;
  else
    if now() < subscription.paid_until then return null; end if;
    select e.anchor + interval '48 hours', e.replacement_id into grace_end, failed_replacement
      from public.billing_verified_grace_evidence(p_brand,null) e
      where e.first_verified_failure < e.anchor + interval '48 hours'
      order by e.first_verified_failure, e.replacement_id
      limit 1;
    if grace_end is not null and now() < grace_end then
      return jsonb_build_object('status', 'grace', 'graceEndsAt', grace_end);
    end if;

    if exists (
        select 1 from public.billing_mandate_replacements r where r.subscription_id = subscription.id
          and r.id is distinct from failed_replacement
          and ((r.activated_at is null and r.closed_at is null)
            or (r.downgrade_plan is not null and r.scheduled_start_at = subscription.paid_until))
      )
      or not exists (
        select 1 from public.ai_usage_cycles c join public.billing_subscription_payments p
          on p.subscription_id = c.subscription_id and p.payment_id = c.source_payment_id
          and p.period_start = c.period_start and p.period_end = c.period_end
        where c.brand_id = p_brand and c.subscription_id = subscription.id
          and c.cycle_kind = 'paid' and c.period_end = subscription.paid_until
      ) then return jsonb_build_object('status', 'needs_review'); end if;

    if grace_end is not null then
      access_end := grace_end;
    elsif subscription.cancel_requested_at <= subscription.paid_until then
      access_end := subscription.paid_until;
    else
      return jsonb_build_object('status', 'needs_review');
    end if;
  end if;

  retain_until := access_end + interval '2160 hours';
  return jsonb_build_object(
    'status', case when now() >= retain_until then 'review_due' else 'retained' end,
    'accessEndedAt', access_end, 'retainUntil', retain_until
  );
end $$;
