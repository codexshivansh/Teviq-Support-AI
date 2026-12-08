alter table public.billing_mandate_replacements
  add column downgrade_handoff_started_at timestamptz,
  add column downgrade_create_claimed_at timestamptz,
  add constraint billing_downgrade_create_after_handoff check (
    downgrade_create_claimed_at is null or
    (downgrade_handoff_started_at is not null and downgrade_plan is not null and previous_cancelled_at is not null)
  );

create or replace function public.create_scheduled_subscription_downgrade(
  p_id uuid, p_replacement uuid, p_owner text, p_consent text, p_provider text,
  p_status text, p_paid_until timestamptz, p_cancel_requested_at timestamptz,
  p_cancelled_at timestamptz, p_plan jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  predecessor_payment text;
  target_amount integer := (p_plan->>'amount_paise')::integer;
  active_handoff boolean := p_consent is not distinct from 'active-downgrade-replace-autopay-v1';
  handoff_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if s.owner_user_id is distinct from p_owner
    or (not active_handoff and p_consent is distinct from 'scheduled-downgrade-autopay-v1')
    or s.subscription_refund_review_required
    or s.provider_start_at is null
    or p_paid_until is distinct from date_trunc('second', p_paid_until)
  then raise exception 'scheduled_downgrade_not_ready'; end if;

  if coalesce(p_plan->>'provider_plan_id', '') !~ '^plan_[A-Za-z0-9]+$'
    or p_plan->>'provider_plan_id' = s.provider_plan_id
    or p_plan->>'currency' is distinct from s.currency
    or target_amount is null or target_amount <= 0 or target_amount >= s.amount_paise
    or public.subscription_token_allowance(p_plan->>'id', false) is null
    or public.subscription_token_allowance(s.plan_version, false) is null
    or public.subscription_token_allowance(p_plan->>'id', false)
      >= public.subscription_token_allowance(s.plan_version, false)
    or jsonb_typeof(p_plan->'features') is distinct from 'array'
    or coalesce((p_plan->>'max_calls_per_day')::integer,0) not between 1 and 1000
    or coalesce((p_plan->>'max_tokens_per_day')::integer,0) not between 1 and 100000
  then raise exception 'invalid_downgrade_plan'; end if;

  select payment.payment_id into strict predecessor_payment
  from public.billing_subscription_payments payment
  where payment.subscription_id = s.id and payment.provider_subscription_id = s.provider_subscription_id
    and payment.amount_paise = s.amount_paise and payment.period_end = p_paid_until
    and payment.period_start <= now() and payment.period_end > now();

  if active_handoff then
    if s.provider_status is distinct from 'active' or p_status is distinct from 'active'
      or s.provider_subscription_id is distinct from p_provider or s.paid_until is distinct from p_paid_until
      or s.cancel_requested_at is not null or s.cancelled_at is not null
      or p_cancel_requested_at is not null or p_cancelled_at is not null
      or s.access_started_at is null or s.review_required or s.renewal_charge_review_required
      or s.paid_until <= now() + interval '72 hours'
    then raise exception 'active_downgrade_not_ready'; end if;

    handoff_at := clock_timestamp();
    insert into public.billing_mandate_replacements (
      id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
      scheduled_start_at, consent_version, previous_cancel_requested_at, downgrade_handoff_started_at
    ) values (
      p_replacement, s.id, s.provider_subscription_id, s.provider_plan_id, s.plan_version,
      s.paid_until, p_consent, handoff_at, handoff_at
    );
    -- Use the existing cancellation fence against late predecessor invoices.
    -- The customer's paid-through date and current plan are independent of AutoPay.
    update public.billing_subscriptions set cancel_requested_at = handoff_at where id = s.id;
  else
    perform public.create_verified_renewal_mandate_intent(
      p_id, p_replacement, p_consent, p_provider, p_status, p_paid_until, p_cancel_requested_at, p_cancelled_at
    );
  end if;
  update public.billing_mandate_replacements
    set plan_version = p_plan->>'id', provider_plan_id = p_plan->>'provider_plan_id',
        downgrade_plan = p_plan, downgrade_owner_user_id = p_owner,
        downgrade_predecessor_payment_id = predecessor_payment,
        previous_plan_version = s.plan_version, previous_provider_plan_id = s.provider_plan_id,
        previous_provider_start_at = s.provider_start_at, previous_amount_paise = s.amount_paise
    where id = p_replacement;
end;
$$;

-- Exactly one caller may create the replacement after the old mandate and its
-- last invoice history are reconciled. Once claimed, recover a timeout by notes.
create function public.claim_active_downgrade_creation(p_replacement uuid, p_owner text, p_checked_at timestamptz)
returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  r public.billing_mandate_replacements%rowtype;
  subscription_for_lock uuid;
begin
  select subscription_id into strict subscription_for_lock from public.billing_mandate_replacements where id = p_replacement;
  select * into strict s from public.billing_subscriptions where id = subscription_for_lock for update;
  select * into strict r from public.billing_mandate_replacements where id = p_replacement for update;

  if r.downgrade_handoff_started_at is null or r.downgrade_plan is null
    or s.owner_user_id is distinct from p_owner or r.downgrade_owner_user_id is distinct from p_owner
    or s.provider_subscription_id is distinct from r.old_provider_subscription_id
    or s.provider_plan_id is distinct from r.previous_provider_plan_id
    or s.provider_start_at is distinct from r.previous_provider_start_at
    or s.plan_version is distinct from r.previous_plan_version or s.amount_paise is distinct from r.previous_amount_paise
    or s.paid_until is distinct from r.scheduled_start_at
    or s.cancel_requested_at is distinct from r.previous_cancel_requested_at
    or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
  then raise exception 'active_downgrade_not_ready'; end if;

  if r.closed_at is not null then return 'closed'; end if;
  if r.provider_subscription_id is not null or r.downgrade_create_claimed_at is not null then return 'already_claimed'; end if;
  if s.provider_status is distinct from 'cancelled' or s.cancelled_at is null
    or s.last_checked_at is distinct from p_checked_at
    or p_checked_at is null or p_checked_at < r.downgrade_handoff_started_at
  then return 'waiting_for_closure'; end if;

  if r.cancel_requested_at is not null or r.scheduled_start_at <= now() + interval '72 hours' then
    update public.billing_mandate_replacements set closed_at = now(), provider_status = 'cancelled' where id = r.id;
    return 'closed';
  end if;

  update public.billing_mandate_replacements
    set downgrade_create_claimed_at = clock_timestamp(), previous_cancelled_at = s.cancelled_at
    where id = r.id;
  return 'claimed';
end;
$$;

revoke all on function public.claim_active_downgrade_creation(uuid,text,timestamptz) from public, anon, authenticated;
grant execute on function public.claim_active_downgrade_creation(uuid,text,timestamptz) to service_role;
