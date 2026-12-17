-- Customer cancellation and provider-confirmed revocation both end trial
-- access. Scheduled cancellation of paid AutoPay keeps access until expiry.
create or replace function public.end_active_trial_on_cancel()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if ((old.cancel_requested_at is null and new.cancel_requested_at is not null)
    or (old.cancelled_at is null and new.cancelled_at is not null))
    and old.access_started_at is not null and new.paid_until is null then
    update public.ai_trial_limits
      set enabled = false, ends_at = least(ends_at, greatest(clock_timestamp(), starts_at + interval '1 microsecond'))
      where brand_id = new.brand_id and access_mode = 'trial';
  end if;
  return new;
end $$;

drop trigger end_active_trial_on_cancel_after_update on public.billing_subscriptions;
create trigger end_active_trial_on_cancel_after_update
  after update of cancel_requested_at, cancelled_at on public.billing_subscriptions
  for each row execute function public.end_active_trial_on_cancel();

-- Check the mandate independently of the access row so trials closed before
-- the trigger upgrade cannot continue to serve. Paid and legacy access keep
-- their existing eligibility checks.
create or replace function public.billing_channel_allowed(p_brand text, p_channel text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  features jsonb;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand;
  if found then
    return not subscription.review_required and (subscription.features ? p_channel) and exists (
      select 1 from public.ai_trial_limits
      where brand_id = p_brand and enabled and starts_at <= now() and ends_at > now()
        and (access_mode = 'paid' or (access_mode = 'trial' and
          subscription.cancel_requested_at is null and subscription.cancelled_at is null))
    );
  end if;
  select o.features into features from public.billing_orders o where o.brand_id = p_brand and o.status = 'activated'
    order by o.activated_at desc, o.id desc limit 1;
  if found then return features ? p_channel; end if;
  if exists (select 1 from public.client_workspace_owners where brand_id = p_brand) then return false; end if;
  return true;
end $$;

-- A date here describes the retention window. It never authorizes deletion.
-- Incomplete historical grace or transition evidence remains under review.
create function public.workspace_retention_preview(p_brand text, p_owner text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  trial_end timestamptz;
  access_end timestamptz;
  retain_until timestamptz;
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
    if exists (
      select 1 from unnest(array['widget','whatsapp','instagram']) as channel
      where public.billing_grace_eligible(p_brand, channel)
    ) then return jsonb_build_object('status', 'grace', 'graceEndsAt', subscription.paid_until + interval '48 hours'); end if;

    if (subscription.cancel_requested_at is null or subscription.cancel_requested_at > subscription.paid_until)
      or exists (
        select 1 from public.billing_mandate_replacements r where r.subscription_id = subscription.id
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
    access_end := subscription.paid_until;
  end if;

  retain_until := access_end + interval '2160 hours';
  return jsonb_build_object(
    'status', case when now() >= retain_until then 'review_due' else 'retained' end,
    'accessEndedAt', access_end, 'retainUntil', retain_until
  );
end $$;

revoke all on function public.workspace_retention_preview(text,text) from public, anon, authenticated;
grant execute on function public.workspace_retention_preview(text,text) to service_role;
