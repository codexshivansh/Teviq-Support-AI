alter table public.billing_mandate_replacements
  alter column scheduled_start_at drop not null,
  add column reactivation_checkout_expires_at timestamptz,
  add column previous_paid_until timestamptz,
  add constraint billing_replacement_has_verified_anchor check (
    (scheduled_start_at is not null or
      (reactivation_checkout_expires_at is not null and activated_at is null))
    and ((reactivation_checkout_expires_at is null) = (previous_paid_until is null))
  );

create function public.create_expired_subscription_reactivation(
  p_id uuid, p_replacement uuid, p_provider text, p_status text, p_paid_until timestamptz,
  p_cancel_requested_at timestamptz, p_cancelled_at timestamptz, p_consent text
) returns void language plpgsql security invoker set search_path = '' as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if s.provider_subscription_id is distinct from p_provider or s.provider_status is distinct from p_status
     or s.paid_until is distinct from p_paid_until or s.paid_until is null or s.paid_until > now()
     or s.cancel_requested_at is distinct from p_cancel_requested_at
     or s.cancelled_at is distinct from p_cancelled_at
     or s.review_required or s.renewal_charge_review_required
     or not (
       (s.provider_status = 'completed' and s.cancel_requested_at is null)
       or (s.provider_status = 'cancelled' and s.cancelled_at is not null)
     ) or coalesce(p_consent, '') = ''
  then raise exception 'reactivation_not_ready'; end if;
  insert into public.billing_mandate_replacements(
    id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
    consent_version, previous_cancel_requested_at, previous_cancelled_at,
    previous_paid_until, reactivation_checkout_expires_at
  ) values (
    p_replacement, s.id, s.provider_subscription_id, s.provider_plan_id, s.plan_version,
    p_consent, s.cancel_requested_at, s.cancelled_at, s.paid_until,
    date_trunc('second', now()) + interval '1 hour'
  );
end
$$;

create function public.apply_expired_subscription_reactivation(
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
     or s.provider_plan_id <> r.provider_plan_id or s.plan_version <> r.plan_version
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

revoke all on function public.create_expired_subscription_reactivation(uuid,uuid,text,text,timestamptz,timestamptz,timestamptz,text),
  public.apply_expired_subscription_reactivation(uuid,text,timestamptz,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean)
  from public, anon, authenticated;
grant execute on function public.create_expired_subscription_reactivation(uuid,uuid,text,text,timestamptz,timestamptz,timestamptz,text),
  public.apply_expired_subscription_reactivation(uuid,text,timestamptz,text,text,integer,text,timestamptz,timestamptz,timestamptz,boolean)
  to service_role;
