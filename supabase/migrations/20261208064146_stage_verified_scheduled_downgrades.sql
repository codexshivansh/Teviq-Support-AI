alter table public.billing_mandate_replacements
  add column downgrade_plan jsonb,
  add column downgrade_owner_user_id text,
  add column downgrade_predecessor_payment_id text references public.billing_subscription_payments(payment_id),
  add constraint billing_scheduled_downgrade_snapshot check (
    (downgrade_plan is null and downgrade_owner_user_id is null and downgrade_predecessor_payment_id is null)
    or (downgrade_plan is not null and jsonb_typeof(downgrade_plan) = 'object'
      and downgrade_owner_user_id is not null and downgrade_predecessor_payment_id is not null
      and previous_plan_version is not null and previous_provider_plan_id is not null
      and previous_provider_start_at is not null and previous_amount_paise is not null
      and scheduled_start_at is not null and reactivation_checkout_expires_at is null)
  );

-- A closed predecessor and a verified current paid period are prerequisites.
-- Creating or authorizing the replacement leaves the current entitlement intact.
create function public.create_scheduled_subscription_downgrade(
  p_id uuid, p_replacement uuid, p_owner text, p_consent text, p_provider text,
  p_status text, p_paid_until timestamptz, p_cancel_requested_at timestamptz,
  p_cancelled_at timestamptz, p_plan jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  predecessor_payment text;
  target_amount integer := (p_plan->>'amount_paise')::integer;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if s.owner_user_id is distinct from p_owner
    or p_consent is distinct from 'scheduled-downgrade-autopay-v1'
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

  perform public.create_verified_renewal_mandate_intent(
    p_id, p_replacement, p_consent, p_provider, p_status, p_paid_until, p_cancel_requested_at, p_cancelled_at
  );
  update public.billing_mandate_replacements
    set plan_version = p_plan->>'id', provider_plan_id = p_plan->>'provider_plan_id',
        downgrade_plan = p_plan, downgrade_owner_user_id = p_owner,
        downgrade_predecessor_payment_id = predecessor_payment,
        previous_plan_version = s.plan_version, previous_provider_plan_id = s.provider_plan_id,
        previous_provider_start_at = s.provider_start_at, previous_amount_paise = s.amount_paise
    where id = p_replacement;
end;
$$;

create function public.apply_scheduled_subscription_downgrade(
  p_replacement uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz,
  p_record_usage boolean
) returns void language plpgsql security definer set search_path = '' as $$
declare
  r public.billing_mandate_replacements%rowtype;
  s public.billing_subscriptions%rowtype;
  subscription_for_lock uuid;
begin
  select subscription_id into strict subscription_for_lock from public.billing_mandate_replacements where id = p_replacement;
  select * into strict s from public.billing_subscriptions where id = subscription_for_lock for update;
  select * into strict r from public.billing_mandate_replacements where id = p_replacement for update;

  if r.downgrade_plan is null or p_provider is null
    or r.provider_subscription_id is distinct from p_provider or p_provider = r.old_provider_subscription_id
    or p_amount is distinct from (r.downgrade_plan->>'amount_paise')::integer
    or p_currency is distinct from r.downgrade_plan->>'currency'
    or p_start is distinct from r.scheduled_start_at or p_end is null or p_end <= p_start
    or p_provider_paid_at is null or p_provider_paid_at < p_start or p_provider_paid_at >= p_end
  then raise exception 'scheduled_downgrade_payment_requires_review'; end if;

  if r.activated_at is not null and exists (
    select 1 from public.billing_subscription_payments
    where subscription_id = s.id and provider_subscription_id = p_provider and payment_id = p_payment
      and invoice_id = p_invoice and period_start = p_start and period_end = p_end
      and amount_paise = p_amount and provider_paid_at = p_provider_paid_at
  ) then return; end if;

  if r.activated_at is not null or r.closed_at is not null or r.cancel_requested_at is not null
    or p_start > now() or p_end <= now()
    or s.owner_user_id is distinct from r.downgrade_owner_user_id
    or s.provider_subscription_id is distinct from r.old_provider_subscription_id
    or s.provider_status is distinct from (case when r.previous_cancelled_at is null then 'completed' else 'cancelled' end)
    or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
    or s.paid_until is distinct from r.scheduled_start_at
    or s.cancel_requested_at is distinct from r.previous_cancel_requested_at
    or s.cancelled_at is distinct from r.previous_cancelled_at
    or s.provider_plan_id is distinct from r.previous_provider_plan_id
    or s.provider_start_at is distinct from r.previous_provider_start_at
    or s.plan_version is distinct from r.previous_plan_version or s.amount_paise is distinct from r.previous_amount_paise
    or not exists (
      select 1 from public.billing_subscription_payments payment
      where payment.payment_id = r.downgrade_predecessor_payment_id and payment.subscription_id = s.id
        and payment.provider_subscription_id = r.old_provider_subscription_id
        and payment.period_end = r.scheduled_start_at and payment.amount_paise = r.previous_amount_paise
    )
  then raise exception 'scheduled_downgrade_payment_requires_review'; end if;

  update public.billing_subscriptions
  set provider_subscription_id = p_provider, provider_start_at = r.scheduled_start_at, provider_status = 'active',
      plan_version = r.plan_version, provider_plan_id = r.provider_plan_id, amount_paise = p_amount, currency = p_currency,
      features = r.downgrade_plan->'features', max_calls_per_day = (r.downgrade_plan->>'max_calls_per_day')::integer,
      max_tokens_per_day = (r.downgrade_plan->>'max_tokens_per_day')::integer,
      cancel_requested_at = null, cancelled_at = null, retry_required = false
  where id = s.id;
  if public.apply_verified_subscription_payment(s.id,p_provider,p_payment,p_invoice,p_amount,p_currency,
    p_start,p_end,p_provider_paid_at) <> 'paid' then
    raise exception 'scheduled_downgrade_payment_requires_review';
  end if;
  if p_record_usage then perform public.record_subscription_usage_cycle(s.id,p_payment); end if;
  update public.billing_mandate_replacements set activated_at = now(), provider_status = 'active' where id = r.id;
end;
$$;

revoke all on function public.create_scheduled_subscription_downgrade(
  uuid,uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,jsonb
), public.apply_scheduled_subscription_downgrade(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean
) from public, anon, authenticated;
grant execute on function public.create_scheduled_subscription_downgrade(
  uuid,uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,jsonb
), public.apply_scheduled_subscription_downgrade(
  uuid,text,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean
) to service_role;

-- A refund arriving before the new invoice posts must use the target plan amount.
create or replace function public.record_unposted_subscription_refund(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_refund text, p_payment_amount integer,
  p_refund_amount integer, p_currency text, p_cumulative_refunded integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  replacement public.billing_mandate_replacements%rowtype;
  existing public.billing_unposted_subscription_refunds%rowtype;
  expected_amount integer;
  recorded_total bigint;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if exists (select 1 from public.billing_subscription_payments where payment_id = p_payment) then
    return 'payment_already_posted';
  end if;
  expected_amount := s.amount_paise;
  if s.provider_subscription_id is distinct from p_provider then
    select * into replacement from public.billing_mandate_replacements
      where subscription_id = p_id and provider_subscription_id = p_provider
        and activated_at is null and closed_at is null for update;
    if not found then raise exception 'unposted_refund_mandate_changed'; end if;
    expected_amount := coalesce((replacement.downgrade_plan->>'amount_paise')::integer,
      (replacement.reactivation_plan->>'amount_paise')::integer, expected_amount);
  end if;
  if expected_amount is distinct from p_payment_amount or s.currency is distinct from p_currency or
    p_refund_amount is null or p_refund_amount <= 0 or p_cumulative_refunded is null or
    p_cumulative_refunded < p_refund_amount or p_cumulative_refunded > p_payment_amount
  then raise exception 'unposted_subscription_refund_evidence_mismatch'; end if;

  select * into existing from public.billing_unposted_subscription_refunds where provider_refund_id = p_refund;
  if found then
    if existing.subscription_id is distinct from p_id or existing.provider_subscription_id is distinct from p_provider or
       existing.payment_id is distinct from p_payment or existing.invoice_id is distinct from p_invoice or
       existing.amount_paise is distinct from p_refund_amount or existing.currency is distinct from p_currency
    then raise exception 'unposted_subscription_refund_identity_conflict'; end if;
    return 'already_recorded';
  end if;

  select coalesce(sum(amount_paise), 0) into recorded_total from public.billing_unposted_subscription_refunds
    where subscription_id = p_id and invoice_id = p_invoice and payment_id = p_payment;
  if recorded_total + p_refund_amount > p_cumulative_refunded then
    raise exception 'unposted_subscription_refund_total_exceeds_evidence';
  end if;
  insert into public.billing_unposted_subscription_refunds(provider_refund_id, subscription_id,
    provider_subscription_id, payment_id, invoice_id, amount_paise, currency)
    values (p_refund, p_id, p_provider, p_payment, p_invoice, p_refund_amount, p_currency);
  update public.billing_subscriptions set subscription_refund_review_required = true where id = p_id;
  return 'recorded';
end
$$;
