-- Financial reporting is read-only. The paid window comes from the verified
-- invoice that allocated the usage cycle. Grace has its own reporting window.
create index ai_wallet_recharges_paid_by_brand
  on public.ai_wallet_recharges (brand_id, paid_at) where status='paid';
create index ai_wallet_auto_topup_completed_by_brand
  on public.ai_wallet_auto_topup_reservations (brand_id, completed_at) where completed_at is not null;

create function public.read_customer_credit_spending(p_brand text,p_actor text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  period_start_at timestamptz;
  period_end_at timestamptz;
  mode text;
  subscription_paise bigint := 0;
  manual_paise numeric;
  automatic_paise numeric;
  subscription_refunds numeric;
  manual_refunds numeric;
  uncredited_refunds numeric;
  automatic_refunds numeric;
begin
  select * into subscription from public.billing_subscriptions
    where brand_id=p_brand and plan_version='credit-subscription-inr-v1' and currency='INR'
      and public.workspace_team_role(p_actor,p_brand)='owner';
  if not found then return null; end if;

  select c.period_start,c.period_end,p.amount_paise
    into period_start_at,period_end_at,subscription_paise
    from public.ai_usage_cycles c
    join public.billing_subscription_payments p on p.subscription_id=c.subscription_id
      and p.payment_id=c.source_payment_id and p.period_start=c.period_start and p.period_end=c.period_end
    where c.brand_id=p_brand and c.subscription_id=subscription.id and c.cycle_kind='paid'
      and c.period_start<=now() and now()<c.period_end;
  if found then
    mode := 'paid';
  elsif exists (select from unnest(array['widget','whatsapp','instagram']) channel(name)
    where public.billing_grace_eligible(p_brand,channel.name)) then
    mode := 'grace';
    period_start_at := subscription.paid_until;
    period_end_at := subscription.paid_until+interval '48 hours';
    subscription_paise := 0;
  else
    return jsonb_build_object('period',null);
  end if;

  select coalesce(sum(total_paise),0) into manual_paise
    from public.ai_wallet_recharges where brand_id=p_brand and currency=subscription.currency
      and status='paid' and provider_payment_id is not null
      and paid_at>=period_start_at and paid_at<period_end_at and paid_at<=now();
  select coalesce(sum(a.total_paise),0) into automatic_paise
    from public.ai_wallet_auto_topup_reservations a
    join public.ai_usage_cycles c on c.id=a.cycle_id and c.brand_id=a.brand_id
      and c.subscription_id=subscription.id
    where a.brand_id=p_brand and a.currency=subscription.currency and a.provider_payment_id is not null
      and a.completed_at is not null and a.completed_at>=period_start_at
      and a.completed_at<period_end_at and a.completed_at<=now();

  -- Refund activity uses Teviq's recorded time, including refunds of older
  -- payments. Review alerts and disputes are not processed refunds.
  select coalesce(sum(f.amount_paise),0) into subscription_refunds
    from public.billing_subscription_payments p
    join public.billing_subscription_refund_events f on f.payment_id=p.payment_id
    where p.subscription_id=subscription.id and f.currency=subscription.currency
      and f.recorded_at>=period_start_at and f.recorded_at<period_end_at and f.recorded_at<=now();
  select coalesce(sum(f.amount_paise) filter (where r.status='paid'),0),
      coalesce(sum(f.amount_paise) filter (where r.status='refunded'),0)
    into manual_refunds,uncredited_refunds
    from public.ai_wallet_recharges r
    join public.ai_wallet_refund_events f on f.recharge_id=r.id and f.provider_payment_id=r.provider_payment_id
      and f.currency=r.currency
    where r.brand_id=p_brand and r.currency=subscription.currency and r.status in ('paid','refunded')
      and f.recorded_at>=period_start_at and f.recorded_at<period_end_at and f.recorded_at<=now();
  select coalesce(sum(f.amount_paise),0) into automatic_refunds
    from public.ai_wallet_auto_topup_reservations a
    join public.ai_usage_cycles c on c.id=a.cycle_id and c.brand_id=a.brand_id
      and c.subscription_id=subscription.id
    join public.ai_wallet_auto_topup_adjustments f on f.reservation_id=a.id
      and f.provider_payment_id=a.provider_payment_id and f.currency=a.currency and f.kind='refund'
    where a.brand_id=p_brand and a.currency=subscription.currency and a.completed_at is not null
      and f.recorded_at>=period_start_at and f.recorded_at<period_end_at and f.recorded_at<=now();

  return jsonb_build_object('period',jsonb_build_object(
    'mode',mode,'startsAt',period_start_at,'endsAt',period_end_at,'currency',subscription.currency,
    'payments',jsonb_build_object('total',(subscription_paise+manual_paise+automatic_paise)::text,
      'subscription',subscription_paise::text,'manualRecharge',manual_paise::text,'autoRecharge',automatic_paise::text),
    'refunds',jsonb_build_object('total',(subscription_refunds+manual_refunds+uncredited_refunds+automatic_refunds)::text,
      'subscription',subscription_refunds::text,'manualRecharge',(manual_refunds+uncredited_refunds)::text,
      'uncreditedRecharge',uncredited_refunds::text,'autoRecharge',automatic_refunds::text)
  ));
end;
$$;
revoke all on function public.read_customer_credit_spending(text,text) from public,anon,authenticated,service_role;
grant execute on function public.read_customer_credit_spending(text,text) to service_role;
