-- Preserve the configured allowance on the subscription, separate from the
-- paid-cycle allowance. Existing contracts do not receive a trial backfill.
alter table public.billing_subscriptions
  add column credit_trial_units bigint,
  add column credit_paid_daily_safety_units integer,
  add constraint credit_subscription_trial_terms check (
    credit_trial_units is null or (
      plan_version='credit-subscription-inr-v1' and credit_trial_units between 1000 and 1000000
      and credit_trial_units % 1000=0 and currency='INR' and amount_paise=99900
      and features='["widget","whatsapp","instagram"]'::jsonb
    )
  ),
  add constraint credit_paid_daily_safety_terms check (
    credit_paid_daily_safety_units is null or (
      plan_version='credit-subscription-inr-v1' and credit_trial_units is not null and credit_paid_daily_safety_units=36000
    )
  );

create function teviq_billing_private.protect_credit_trial_terms()
returns trigger language plpgsql set search_path = '' as $$
begin
  if old.credit_trial_units is distinct from new.credit_trial_units
    or old.credit_paid_daily_safety_units is distinct from new.credit_paid_daily_safety_units
    or (old.plan_version <> new.plan_version and (
      old.plan_version='credit-subscription-inr-v1' or new.plan_version='credit-subscription-inr-v1'
    )) then
    raise exception 'credit_subscription_terms_immutable';
  end if;
  if old.credit_trial_units is not null and old.provider_plan_id is distinct from new.provider_plan_id then
    raise exception 'credit_subscription_terms_immutable';
  end if;
  return new;
end;
$$;
revoke all on function teviq_billing_private.protect_credit_trial_terms() from public,anon,authenticated,service_role;
create trigger protect_credit_trial_terms
  before update of credit_trial_units,credit_paid_daily_safety_units,plan_version,provider_plan_id
  on public.billing_subscriptions for each row execute function teviq_billing_private.protect_credit_trial_terms();

create function public.customer_credit_trial_status(p_brand text,p_actor text)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if public.workspace_team_role(p_actor,p_brand) is distinct from 'owner' then
    return 'unavailable';
  end if;
  if not exists (select from public.billing_verified_business_workspaces where brand_id=p_brand) then
    return 'verification_required';
  end if;
  return public.verified_business_trial_status(p_brand,p_actor);
end;
$$;
revoke all on function public.customer_credit_trial_status(text,text) from public,anon,authenticated,service_role;
grant execute on function public.customer_credit_trial_status(text,text) to service_role;

create function public.reserve_customer_credit_subscription(
  p_brand text,p_actor text,p_subscription uuid,p_provider_plan text,p_trial_units bigint,
  p_paid_daily_safety_units integer default null
) returns public.billing_subscriptions
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  eligibility text;
  trial_start timestamptz;
begin
  if p_brand='teviq' or coalesce(p_provider_plan,'') !~ '^plan_[A-Za-z0-9]+$'
    or p_trial_units is null or p_trial_units not between 1000 and 1000000 or p_trial_units % 1000<>0
    or (p_paid_daily_safety_units is not null and p_paid_daily_safety_units<>36000) then
    raise exception 'credit_subscription_terms_invalid';
  end if;
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor,p_brand) is distinct from 'owner' then
    raise exception 'workspace_access_denied';
  end if;
  if exists(select from public.billing_subscriptions where brand_id=p_brand) then
    raise exception 'subscription_exists';
  end if;
  if exists(select from public.ai_trial_limits where brand_id=p_brand
    and (access_mode='internal' or (access_mode='paid' and ends_at>now()))) then
    raise exception 'existing_access';
  end if;
  eligibility := public.customer_credit_trial_status(p_brand,p_actor);
  case eligibility
    when 'available' then null;
    when 'used' then raise exception 'verified_business_trial_already_used';
    when 'checkout_pending' then raise exception 'verified_business_trial_checkout_pending';
    when 'verification_required' then raise exception 'verified_business_trial_required';
    else raise exception 'trial_eligibility_unavailable';
  end case;

  trial_start := date_trunc('second',clock_timestamp());
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
    trial_started_at,trial_ends_at,credit_trial_units,credit_paid_daily_safety_units)
  values(p_subscription,p_brand,p_actor,'credit-subscription-inr-v1',p_provider_plan,99900,'INR',
    '["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',trial_start,trial_start+interval '78 hours',
    p_trial_units,p_paid_daily_safety_units) returning * into s;
  return s;
end;
$$;
revoke all on function public.reserve_customer_credit_subscription(text,text,uuid,text,bigint,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_customer_credit_subscription(text,text,uuid,text,bigint,integer) to service_role;

-- Apply the paid safety snapshot in the same transaction as the verified paid
-- entitlement. The funded admission check still requires the matching cycle.
create or replace function public.apply_verified_subscription_payment(
  p_id uuid, p_provider text, p_payment text, p_invoice text, p_amount integer,
  p_currency text, p_start timestamptz, p_end timestamptz, p_provider_paid_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  previous public.billing_subscription_payments%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id = p_id for update;
  if p_provider is not null and s.provider_subscription_id is distinct from p_provider then
    raise exception 'subscription_mandate_changed';
  end if;
  if s.review_required then raise exception 'Billing review required'; end if;
  if p_amount is distinct from s.amount_paise or p_currency is distinct from s.currency
     or p_start is null or p_end is null or p_start < coalesce(s.direct_paid_conversion_at,s.trial_ends_at) or p_end <= p_start
     or coalesce(p_payment, '') = '' or coalesce(p_invoice, '') = ''
     or p_provider_paid_at <= 'epoch'::timestamptz or p_provider_paid_at > clock_timestamp() then
    raise exception 'Invalid invoice';
  end if;

  select * into previous from public.billing_subscription_payments where payment_id = p_payment;
  if found then
    if previous.subscription_id <> p_id or previous.invoice_id <> p_invoice
       or previous.provider_subscription_id is distinct from s.provider_subscription_id
       or previous.period_start <> p_start or previous.period_end <> p_end
       or previous.amount_paise <> p_amount then
      raise exception 'Payment reused or invoice evidence changed';
    end if;
    return 'already_applied';
  end if;

  begin
    insert into public.billing_subscription_payments(
      payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_paid_at
    ) values (p_payment, p_invoice, p_id, p_start, p_end, p_amount, p_provider_paid_at);
  exception when raise_exception then
    if p_provider is null or sqlerrm <> 'renewal_charge_after_cancellation_requires_review' then
      raise;
    end if;
    perform public.record_billing_renewal_charge_review(
      p_id, p_provider, p_provider, null, 'renewal_after_cancellation', 'charge_after_cancellation', p_invoice, p_payment
    );
    return 'renewal_review_required';
  end;
  update public.billing_subscriptions set paid_until = greatest(paid_until, p_end) where id = p_id;
  insert into public.ai_trial_limits(
    brand_id, enabled, access_mode, no_cap, starts_at, ends_at, max_calls_per_day, max_tokens_per_day
  ) values (s.brand_id, true, 'paid', false, p_start, p_end, s.max_calls_per_day,
    coalesce(s.credit_paid_daily_safety_units,s.max_tokens_per_day))
  on conflict (brand_id) do update set enabled = true, access_mode = 'paid', no_cap = false,
    starts_at = least(ai_trial_limits.starts_at, excluded.starts_at),
    ends_at = greatest(ai_trial_limits.ends_at, excluded.ends_at),
    max_calls_per_day = excluded.max_calls_per_day, max_tokens_per_day = excluded.max_tokens_per_day;
  return 'paid';
end;
$$;

create or replace function public.record_subscription_usage_cycle(p_subscription uuid,p_payment text default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype;
 payment public.billing_subscription_payments%rowtype;
 cycle_start timestamptz; cycle_end timestamptz;
 allowance bigint; legacy_usage bigint; current_id uuid; kind text;
begin
 select * into strict s from public.billing_subscriptions where id=p_subscription for update;
 if p_payment is null then
   if s.access_started_at is null then raise exception 'Trial authorization not recorded'; end if;
   cycle_start:=s.access_started_at;
   cycle_end:=least(s.trial_ends_at,s.access_started_at+interval '72 hours');
   kind:='trial';
 else
   select * into strict payment from public.billing_subscription_payments
     where subscription_id=p_subscription and payment_id=p_payment;
   cycle_start:=payment.period_start; cycle_end:=payment.period_end; kind:='paid';
 end if;
 allowance:=case when p_payment is null and s.plan_version='credit-subscription-inr-v1'
   then s.credit_trial_units else public.subscription_token_allowance(s.plan_version,p_payment is null) end;
 if allowance is null then raise exception 'Unknown plan version'; end if;
 if cycle_start>=cycle_end then raise exception 'Invalid cycle period'; end if;
 select id into current_id from public.ai_usage_cycles
   where brand_id=s.brand_id and period_start=cycle_start for update;
 if found then
   if not exists(select 1 from public.ai_usage_cycles where id=current_id
     and period_end=cycle_end and cycle_kind=kind
     and source_payment_id is not distinct from p_payment
     and (p_payment is not null or s.plan_version<>'credit-subscription-inr-v1' or included_allowance=allowance)) then
     raise exception 'Conflicting cycle';
   end if;
   return current_id;
 end if;
 select coalesce(sum(coalesce(e.total_tokens,e.reserved_tokens)),0) into legacy_usage
   from public.ai_usage_events e where e.brand_id=s.brand_id
   and e.created_at>=cycle_start and e.created_at<cycle_end
   and not exists(select 1 from public.ai_wallet_reservations w where w.id=e.id);
 current_id:=gen_random_uuid();
 insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,
   included_allowance,included_used,legacy_overage_tokens,cycle_kind,source_payment_id)
 values(current_id,s.brand_id,s.id,cycle_start,cycle_end,allowance,
   least(legacy_usage,allowance),greatest(legacy_usage-allowance,0),kind,p_payment);
 return current_id;
end $$;

create or replace function public.start_subscription_trial_for_mandate(p_id uuid,p_provider text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  plan text;
begin
  select plan_version into plan from public.billing_subscriptions
    where id=p_id and provider_subscription_id=p_provider for update;
  if not found then raise exception 'subscription_mandate_changed'; end if;
  perform public.start_subscription_trial(p_id);
  if plan='credit-subscription-inr-v1'
    and exists(select from public.billing_subscriptions where id=p_id and access_started_at is not null)
  then
    perform public.record_subscription_usage_cycle(p_id);
  end if;
end;
$$;
