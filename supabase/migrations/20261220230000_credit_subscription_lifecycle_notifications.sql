alter table public.ai_wallet_usage_alerts
  add column credit_subscription_id uuid references public.billing_subscriptions(id),
  add column credit_mandate_id text,
  add column credit_billing_boundary timestamptz,
  add column credit_failed_invoice_id text,
  drop constraint ai_wallet_usage_alert_kind_check,
  add constraint ai_wallet_usage_alert_kind_check check (
    (credit_subscription_id is null and credit_mandate_id is null
      and credit_billing_boundary is null and credit_failed_invoice_id is null and (
      (credit_recharge_id is null and (
        (kind='included_usage' and cycle_id is not null and window_ends_at is null
          and threshold_percent is not null and threshold_percent in (50,80,90,95,100))
        or (kind='credit_included_usage' and cycle_id is not null and window_ends_at is null
          and threshold_percent is not null and threshold_percent in (75,90,100))
        or (kind='low_prepaid' and cycle_id is null and window_ends_at is null and threshold_percent is null)
        or (kind in ('daily_spending_cap','credit_daily_cap') and cycle_id is not null
          and window_ends_at is not null and threshold_percent is null)
        or (kind in ('cycle_spending_cap','insufficient_credit','credit_cycle_cap','credit_shortfall',
          'credit_exhausted','credit_subscription_paid','credit_renewal_paid')
          and cycle_id is not null and window_ends_at is null and threshold_percent is null)
      ))
      or (kind='credit_recharge_paid' and credit_recharge_id is not null and cycle_id is null
        and window_ends_at is null and threshold_percent is null)
    ))
    or (kind in ('credit_trial_conversion','credit_subscription_payment_failed','credit_subscription_cancelled')
      and credit_subscription_id is not null and coalesce(credit_mandate_id,'') ~ '^sub_[A-Za-z0-9]+$'
      and credit_billing_boundary is not null and isfinite(credit_billing_boundary)
      and case when kind='credit_subscription_payment_failed'
        then coalesce(credit_failed_invoice_id,'') ~ '^inv_[A-Za-z0-9]+$'
        else credit_failed_invoice_id is null end
      and cycle_id is null and credit_recharge_id is null and window_ends_at is null and threshold_percent is null)
  );

create unique index ai_wallet_alert_credit_paid_cycle_once on public.ai_wallet_usage_alerts(cycle_id)
  where kind in ('credit_subscription_paid','credit_renewal_paid');
create unique index ai_wallet_alert_credit_subscription_notice_once on public.ai_wallet_usage_alerts
  (credit_subscription_id,kind,credit_mandate_id,credit_billing_boundary) where credit_subscription_id is not null;

create function public.credit_notification_group(p_kind text)
returns text language sql immutable set search_path = '' as $$
  select case
    when p_kind in ('credit_included_usage','credit_daily_cap','credit_cycle_cap','credit_shortfall','credit_exhausted')
      then 'usage'
    when p_kind in ('credit_recharge_paid','credit_subscription_paid','credit_renewal_paid',
      'credit_trial_conversion','credit_subscription_payment_failed','credit_subscription_cancelled')
      then 'payments'
  end;
$$;

create or replace function public.credit_notification_enabled(p_brand text,p_kind text,p_created_at timestamptz)
returns boolean language sql stable set search_path = '' as $$
  select case
    when public.credit_notification_group(p_kind) is null then true
    when not exists(select from public.billing_subscriptions
      where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then false
    else coalesce((select coalesce(p_created_at >=
      case when public.credit_notification_group(p_kind)='payments' then p.payments_since else p.usage_since end,false)
      from public.credit_billing_notification_preferences p where p.brand_id=p_brand),true)
  end;
$$;

create or replace function public.read_customer_credit_notifications(p_brand text,p_actor text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  settings public.credit_billing_notification_preferences%rowtype;
begin
  if public.workspace_team_role(p_actor,p_brand) is distinct from 'owner'
    or not exists(select from public.billing_subscriptions
      where brand_id=p_brand and plan_version='credit-subscription-inr-v1') then return null; end if;
  select * into settings from public.credit_billing_notification_preferences where brand_id=p_brand;
  return jsonb_build_object(
    'usage',settings.brand_id is null or settings.usage_since is not null,
    'payments',settings.brand_id is null or settings.payments_since is not null,
    'events',coalesce((
      select jsonb_agg(jsonb_build_object('id',id,'kind',kind,'threshold',threshold_percent,'at',created_at,
        'scheduledAt',case when kind='credit_trial_conversion' then credit_billing_boundary end)
        order by created_at desc,id desc)
      from (select id,kind,threshold_percent,created_at,credit_billing_boundary from public.ai_wallet_usage_alerts
        where brand_id=p_brand and public.credit_notification_group(kind) is not null
        order by created_at desc,id desc limit 12) recent
    ),'[]'::jsonb)
  );
end;
$$;

-- This is the next billable boundary, backed by a verified paid cycle or
-- the exact authorized trial. A dangling invoice or an abandoned trial has
-- no billable boundary for customer notices.
create function public.credit_subscription_notice_boundary(s public.billing_subscriptions)
returns timestamptz language sql stable set search_path = '' as $$
  select case when s.paid_until is not null and exists(
      select from public.ai_usage_cycles c join public.billing_subscription_payments p
        on p.payment_id=c.source_payment_id and p.subscription_id=c.subscription_id
        and p.period_start=c.period_start and p.period_end=c.period_end
      where c.subscription_id=s.id and c.brand_id=s.brand_id and c.cycle_kind='paid' and c.period_end=s.paid_until
    ) then s.paid_until
    when s.paid_until is null and s.credit_trial_units is not null and s.provider_start_at=s.trial_ends_at
      and exists(select from public.ai_usage_cycles c where c.subscription_id=s.id and c.brand_id=s.brand_id
        and c.cycle_kind='trial' and c.period_start=s.access_started_at and c.included_allowance=s.credit_trial_units
        and c.period_end=least(s.trial_ends_at,s.access_started_at+interval '72 hours'))
      then s.trial_ends_at end
  where s.plan_version='credit-subscription-inr-v1' and s.currency='INR' and s.provider_subscription_id is not null
    and s.cancel_requested_at is null and s.cancelled_at is null and not s.retry_required
    and not (s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required);
$$;

-- Only the reconciler can supply a completed Razorpay read. Fence it against
-- the exact persisted observation before creating an event.
create function public.record_credit_subscription_notice(
  p_subscription uuid,p_provider text,p_checked_at timestamptz,p_status text,p_failed_invoice text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  boundary_at timestamptz;
  action_at timestamptz:=clock_timestamp();
  notice_kind text;
begin
  if p_checked_at is null or not isfinite(p_checked_at) or p_checked_at<=action_at-interval '10 minutes'
    or p_checked_at>action_at then return false; end if;
  select * into s from public.billing_subscriptions where id=p_subscription and provider_subscription_id=p_provider
    and last_checked_at=p_checked_at and provider_status=p_status and plan_version='credit-subscription-inr-v1'
    for no key update;
  if not found then return false; end if;
  boundary_at:=public.credit_subscription_notice_boundary(s);
  if s.paid_until is null and p_status='authenticated' and p_failed_invoice is null
    and action_at<boundary_at and action_at>=boundary_at-interval '24 hours' then
    notice_kind:='credit_trial_conversion';
  elsif p_status in ('pending','halted') and coalesce(p_failed_invoice,'') ~ '^inv_[A-Za-z0-9]+$'
    and p_checked_at>=boundary_at and not exists(select from public.billing_subscription_payments p
      where p.subscription_id=s.id and (p.invoice_id=p_failed_invoice or p.period_start=boundary_at)) then
    notice_kind:='credit_subscription_payment_failed';
  else return false;
  end if;

  insert into public.ai_wallet_usage_alerts(brand_id,kind,created_at,credit_subscription_id,
    credit_mandate_id,credit_billing_boundary,credit_failed_invoice_id)
    values(s.brand_id,notice_kind,action_at,s.id,p_provider,boundary_at,p_failed_invoice)
  on conflict do nothing;
  return found;
end;
$$;

create function public.record_credit_subscription_paid_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  previous_period boolean;
begin
  if not exists(select from public.billing_subscriptions s join public.billing_subscription_payments p
      on p.subscription_id=s.id and p.payment_id=new.source_payment_id
      and p.period_start=new.period_start and p.period_end=new.period_end
    where s.id=new.subscription_id and s.brand_id=new.brand_id and s.plan_version='credit-subscription-inr-v1'
      and p.created_at>=clock_timestamp()-interval '23 hours' and new.period_end>clock_timestamp()) then
    return null;
  end if;
  select exists(select from public.billing_subscription_payments p
    where p.subscription_id=new.subscription_id and p.period_end<=new.period_start) into previous_period;
  insert into public.ai_wallet_usage_alerts(brand_id,cycle_id,kind,created_at)
    values(new.brand_id,new.id,case when previous_period then 'credit_renewal_paid' else 'credit_subscription_paid' end,clock_timestamp())
    on conflict do nothing;
  return null;
end;
$$;
create trigger record_credit_subscription_paid_alert after insert on public.ai_usage_cycles
  for each row when (new.cycle_kind='paid' and new.source_payment_id is not null)
  execute function public.record_credit_subscription_paid_alert();

create function public.record_credit_subscription_cancelled_alert()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_wallet_usage_alerts(brand_id,kind,created_at,credit_subscription_id,
    credit_mandate_id,credit_billing_boundary)
    values(new.brand_id,'credit_subscription_cancelled',clock_timestamp(),new.id,new.provider_subscription_id,new.cancelled_at)
    on conflict do nothing;
  return null;
end;
$$;
create trigger record_credit_subscription_cancelled_alert after update of cancelled_at on public.billing_subscriptions
  for each row when (new.plan_version='credit-subscription-inr-v1' and old.cancelled_at is null and new.cancelled_at is not null
    and new.provider_subscription_id is not null and (new.access_started_at is not null or new.paid_until is not null)
    and (new.provider_status='cancelled' or (new.cancel_requested_at is not null and new.provider_status in ('completed','expired'))))
  execute function public.record_credit_subscription_cancelled_alert();

create function public.credit_lifecycle_notification_is_current(alert public.ai_wallet_usage_alerts)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  boundary_at timestamptz;
begin
  if alert.kind in ('credit_subscription_paid','credit_renewal_paid') then
    return exists(select from public.ai_usage_cycles c
      join public.billing_subscription_payments p on p.payment_id=c.source_payment_id
        and p.subscription_id=c.subscription_id and p.period_start=c.period_start and p.period_end=c.period_end
      join public.billing_subscriptions subscription on subscription.id=c.subscription_id
        and subscription.brand_id=c.brand_id
      where c.id=alert.cycle_id and c.brand_id=alert.brand_id and c.cycle_kind='paid' and now()<c.period_end
        and subscription.plan_version='credit-subscription-inr-v1'
        and not subscription.subscription_refund_review_required
        and not exists(select from public.billing_subscription_refund_events r where r.payment_id=p.payment_id));
  end if;

  select * into s from public.billing_subscriptions where id=alert.credit_subscription_id and brand_id=alert.brand_id
    and plan_version='credit-subscription-inr-v1' and provider_subscription_id=alert.credit_mandate_id;
  if not found then return false; end if;
  if alert.kind='credit_subscription_cancelled' then
    return s.cancelled_at is not distinct from alert.credit_billing_boundary
      and (s.provider_status='cancelled' or (s.cancel_requested_at is not null and s.provider_status in ('completed','expired')));
  end if;

  boundary_at:=public.credit_subscription_notice_boundary(s);
  if boundary_at is distinct from alert.credit_billing_boundary then return false; end if;
  case alert.kind
    when 'credit_trial_conversion' then
      return s.paid_until is null and s.provider_status='authenticated' and clock_timestamp()<boundary_at;
    when 'credit_subscription_payment_failed' then
      return s.provider_status in ('pending','halted') and clock_timestamp()>=boundary_at
        and not exists(select from public.billing_subscription_payments p
          where p.subscription_id=s.id and (p.invoice_id=alert.credit_failed_invoice_id or p.period_start=boundary_at));
    else return false;
  end case;
end;
$$;

create function public.read_credit_trial_notice_terms(p_alert uuid,p_lease uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('chargeAt',a.credit_billing_boundary,'amountMinor',s.amount_paise,'currency',s.currency)
  from public.ai_wallet_usage_alerts a
  join public.ai_wallet_alert_emails j on j.alert_id=a.id and j.brand_id=a.brand_id
  join public.billing_subscriptions s on s.id=a.credit_subscription_id and s.brand_id=a.brand_id
  where a.id=p_alert and a.kind='credit_trial_conversion' and j.lease_id=p_lease
    and j.status='queued' and j.lease_until>clock_timestamp() and j.expires_at>clock_timestamp();
$$;

create or replace function public.credit_notification_is_current(alert public.ai_wallet_usage_alerts)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  balance numeric;
begin
  if not public.credit_notification_enabled(alert.brand_id,alert.kind,alert.created_at) then return false; end if;

  if alert.kind in ('credit_subscription_paid','credit_renewal_paid','credit_trial_conversion',
    'credit_subscription_payment_failed','credit_subscription_cancelled') then
    return public.credit_lifecycle_notification_is_current(alert);
  end if;
  if alert.kind='credit_recharge_paid' then
    return exists(select from public.ai_wallet_recharges
      where id=alert.credit_recharge_id and brand_id=alert.brand_id and status='paid'
        and provider_payment_id is not null and refund_reversed_at is null and not review_required);
  end if;
  balance:=public.credit_notification_balance(alert.brand_id,alert.cycle_id);
  if balance is null then return false; end if;
  case alert.kind
    when 'credit_included_usage' then
      return exists(select from public.ai_usage_cycles
        where id=alert.cycle_id and now()<period_end)
        and not exists(select from public.ai_wallet_usage_alerts newer
          where newer.cycle_id=alert.cycle_id and (newer.kind='credit_exhausted'
            or (newer.kind='credit_included_usage' and newer.threshold_percent>alert.threshold_percent)));
    when 'credit_exhausted' then return balance=0;
    when 'credit_shortfall' then
      return balance>0 and not exists(select from public.ai_wallet_usage_alerts
        where brand_id=alert.brand_id and kind='credit_recharge_paid' and created_at>alert.created_at);
    when 'credit_daily_cap' then
      return clock_timestamp()<alert.window_ends_at and exists(select from public.ai_spending_policies
        where brand_id=alert.brand_id and daily_cap_subpaise is not null);
    when 'credit_cycle_cap' then
      return exists(select from public.ai_spending_policies
        where brand_id=alert.brand_id and cycle_cap_subpaise is not null);
    else return false;
  end case;
end;
$$;

revoke all on function public.credit_notification_group(text),
  public.credit_subscription_notice_boundary(public.billing_subscriptions),
  public.record_credit_subscription_notice(uuid,text,timestamptz,text,text),
  public.record_credit_subscription_paid_alert(),public.record_credit_subscription_cancelled_alert(),
  public.credit_lifecycle_notification_is_current(public.ai_wallet_usage_alerts),
  public.read_credit_trial_notice_terms(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.record_credit_subscription_notice(uuid,text,timestamptz,text,text),
  public.read_credit_trial_notice_terms(uuid,uuid) to service_role;
