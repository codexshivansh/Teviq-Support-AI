alter table public.billing_mandate_replacements
  add column reactivation_plan jsonb,
  add column previous_plan_version text,
  add column previous_provider_plan_id text,
  add column previous_provider_start_at timestamptz,
  add column previous_amount_paise integer;

create function public.create_expired_reactivation_with_plan(
  p_id uuid, p_replacement uuid, p_provider text, p_status text, p_paid_until timestamptz,
  p_cancel_requested_at timestamptz, p_cancelled_at timestamptz, p_consent text, p_plan jsonb
) returns void language plpgsql security invoker set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  if coalesce(p_plan->>'provider_plan_id','') !~ '^plan_[A-Za-z0-9]+$'
    or public.subscription_token_allowance(p_plan->>'id',false) is null
    or coalesce((p_plan->>'amount_paise')::integer,0) <= 0
    or p_plan->>'currency' is distinct from 'INR'
    or jsonb_typeof(p_plan->'features') is distinct from 'array'
    or coalesce((p_plan->>'max_calls_per_day')::integer,0) not between 1 and 1000
    or coalesce((p_plan->>'max_tokens_per_day')::integer,0) not between 1 and 100000
  then raise exception 'invalid_reactivation_plan'; end if;

  perform public.create_expired_subscription_reactivation(
    p_id,p_replacement,p_provider,p_status,p_paid_until,p_cancel_requested_at,p_cancelled_at,p_consent
  );
  select * into strict s from public.billing_subscriptions where id = p_id;
  update public.billing_mandate_replacements
    set plan_version = p_plan->>'id', provider_plan_id = p_plan->>'provider_plan_id',
        reactivation_plan = p_plan, previous_plan_version = s.plan_version,
        previous_provider_plan_id = s.provider_plan_id, previous_provider_start_at = s.provider_start_at,
        previous_amount_paise = s.amount_paise
    where id = p_replacement;
end
$$;

revoke all on function public.create_expired_reactivation_with_plan(uuid,uuid,text,text,timestamptz,timestamptz,timestamptz,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.create_expired_reactivation_with_plan(uuid,uuid,text,text,timestamptz,timestamptz,timestamptz,text,jsonb)
  to service_role;

create or replace function public.apply_expired_subscription_reactivation(
  p_replacement uuid, p_provider text, p_provider_start timestamptz,
  p_payment text, p_invoice text, p_amount integer, p_currency text,
  p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz,
  p_record_usage boolean
) returns void language plpgsql security invoker set search_path = '' as $$
declare
  r public.billing_mandate_replacements%rowtype;
  s public.billing_subscriptions%rowtype;
  target_subscription uuid;
  result text;
begin
  select subscription_id into strict target_subscription from public.billing_mandate_replacements where id = p_replacement;
  select * into strict s from public.billing_subscriptions where id = target_subscription for update;
  select * into strict r from public.billing_mandate_replacements where id = p_replacement for update;
  if r.activated_at is not null and r.provider_subscription_id = p_provider and exists (
    select 1 from public.billing_subscription_payments
    where subscription_id = s.id and provider_subscription_id = p_provider and payment_id = p_payment
      and invoice_id = p_invoice and period_start = p_start and period_end = p_end and amount_paise = p_amount
  ) then return; end if;
  if r.reactivation_checkout_expires_at is null or r.activated_at is not null or r.closed_at is not null
     or r.cancel_requested_at is not null or r.provider_subscription_id is distinct from p_provider
     or p_provider is null or s.provider_subscription_id is distinct from r.old_provider_subscription_id
     or s.paid_until is distinct from r.previous_paid_until or s.review_required or s.renewal_charge_review_required
     or s.provider_status not in ('cancelled','completed')
     or s.cancel_requested_at is distinct from r.previous_cancel_requested_at
     or s.cancelled_at is distinct from r.previous_cancelled_at
     or s.provider_plan_id <> coalesce(r.previous_provider_plan_id,r.provider_plan_id)
     or s.plan_version <> coalesce(r.previous_plan_version,r.plan_version)
     or s.amount_paise <> coalesce(r.previous_amount_paise,s.amount_paise)
     or p_provider_start is null or p_provider_start < date_trunc('second',r.created_at)
     or p_provider_start >= r.reactivation_checkout_expires_at
     or p_start is distinct from p_provider_start or p_start < r.previous_paid_until or p_start > now()
     or p_end is null or p_end <= now() or p_provider_paid_at is null
     or p_provider_paid_at < p_provider_start
  then raise exception 'reactivation_payment_requires_review'; end if;

  -- Move the continuity boundary only inside the same transaction that inserts
  -- the new verified payment. Any failure rolls back the mandate and entitlement.
  update public.billing_subscriptions
     set provider_subscription_id = p_provider, provider_start_at = p_provider_start,
         provider_status = 'active', paid_until = p_start,
         plan_version = r.plan_version, provider_plan_id = r.provider_plan_id,
         amount_paise = coalesce((r.reactivation_plan->>'amount_paise')::integer,s.amount_paise),
         currency = coalesce(r.reactivation_plan->>'currency',s.currency),
         features = coalesce(r.reactivation_plan->'features',s.features),
         max_calls_per_day = coalesce((r.reactivation_plan->>'max_calls_per_day')::integer,s.max_calls_per_day),
         max_tokens_per_day = coalesce((r.reactivation_plan->>'max_tokens_per_day')::integer,s.max_tokens_per_day),
         cancel_requested_at = null, cancelled_at = null
   where id = s.id;
  result := public.apply_verified_subscription_payment(
    s.id,p_provider,p_payment,p_invoice,p_amount,p_currency,p_start,p_end,p_provider_paid_at
  );
  if result <> 'paid' then raise exception 'reactivation_payment_requires_review'; end if;
  update public.ai_trial_limits set starts_at = p_start where brand_id = s.brand_id;
  if p_record_usage then perform public.record_subscription_usage_cycle(s.id,p_payment); end if;
  update public.billing_mandate_replacements
     set scheduled_start_at = p_provider_start, activated_at = now(), provider_status = 'active'
   where id = r.id;
end
$$;
