alter table public.billing_mandate_replacements
  add column previous_cancel_requested_at timestamptz,
  add column previous_cancelled_at timestamptz;

-- Bind the intent to the closed mandate that the server just verified.
create function public.create_verified_renewal_mandate_intent(
  p_id uuid, p_replacement uuid, p_consent text, p_provider text,
  p_status text, p_paid_until timestamptz, p_cancel_requested_at timestamptz, p_cancelled_at timestamptz
) returns void language plpgsql security invoker set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if s.provider_subscription_id is distinct from p_provider
    or s.provider_status is distinct from p_status
    or s.paid_until is distinct from p_paid_until
    or s.cancel_requested_at is distinct from p_cancel_requested_at
    or s.cancelled_at is distinct from p_cancelled_at
    or s.review_required or s.renewal_charge_review_required
    or s.paid_until is null or s.paid_until <= now() + interval '72 hours'
    or s.access_started_at is null or coalesce(p_consent, '') = ''
    or not (
      (s.provider_status = 'completed' and s.cancel_requested_at is null and s.cancelled_at is null)
      or (s.provider_status = 'cancelled' and s.cancelled_at is not null)
    )
  then raise exception 'renewal_not_ready'; end if;
  insert into public.billing_mandate_replacements(
    id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
    scheduled_start_at, consent_version, previous_cancel_requested_at, previous_cancelled_at
  ) values (
    p_replacement, s.id, s.provider_subscription_id, s.provider_plan_id, s.plan_version,
    s.paid_until, p_consent, s.cancel_requested_at, s.cancelled_at
  );
end
$$;

create or replace function public.activate_renewal_mandate(p_replacement uuid)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  r public.billing_mandate_replacements%rowtype;
  s public.billing_subscriptions%rowtype;
  subscription_id_for_lock uuid;
begin
  select subscription_id into strict subscription_id_for_lock from public.billing_mandate_replacements where id = p_replacement;
  select * into strict s from public.billing_subscriptions where id = subscription_id_for_lock for update;
  select * into strict r from public.billing_mandate_replacements where id = p_replacement for update;
  if r.activated_at is not null then return; end if;
  if r.closed_at is not null or r.cancel_requested_at is not null
    or r.provider_subscription_id is null or r.provider_status <> 'authenticated'
    or s.provider_subscription_id is distinct from r.old_provider_subscription_id
    or s.provider_plan_id <> r.provider_plan_id or s.plan_version <> r.plan_version
    or s.paid_until is distinct from r.scheduled_start_at or s.paid_until <= now()
    or s.review_required or s.renewal_charge_review_required
    or s.cancel_requested_at is distinct from r.previous_cancel_requested_at
    or s.cancelled_at is distinct from r.previous_cancelled_at
    or s.provider_status <> (case when r.previous_cancelled_at is null then 'completed' else 'cancelled' end)
  then raise exception 'Renewal mandate cannot activate'; end if;
  update public.billing_subscriptions
    set provider_subscription_id = r.provider_subscription_id,
        provider_start_at = r.scheduled_start_at,
        provider_status = 'authenticated',
        cancel_requested_at = null,
        cancelled_at = null
  where id = s.id;
  update public.billing_mandate_replacements set activated_at = now() where id = r.id;
end
$$;

revoke all on function public.create_verified_renewal_mandate_intent(uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.create_verified_renewal_mandate_intent(uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz)
  to service_role;
