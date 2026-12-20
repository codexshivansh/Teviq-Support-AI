-- Credit billing history separates payment evidence from refunds and from
-- incomplete orders. It never uses token events as money movements.
create function public.read_customer_credit_billing_history(
  p_brand text,p_actor text,p_before_at timestamptz,p_before_id text
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  history jsonb;
begin
  if (p_before_at is null) <> (p_before_id is null)
    or (p_before_at is not null and not isfinite(p_before_at))
    or (p_before_id is not null and length(p_before_id) not between 1 and 192) then
    raise exception 'invalid_history_cursor';
  end if;
  select * into subscription from public.billing_subscriptions
    where brand_id=p_brand and plan_version='credit-subscription-inr-v1' and currency='INR'
      and public.workspace_team_role(p_actor,p_brand)='owner';
  if not found then return null; end if;

  with entries as (
    select 'subscription:'||p.invoice_id as id,'subscription' as kind,'paid' as status,
      coalesce(p.provider_paid_at,p.created_at) as occurred_at,p.amount_paise::bigint as amount_paise,
      subscription.currency as currency,p.invoice_id,p.period_start,p.period_end,
      null::bigint as credit_units,null::bigint as net_paise,null::bigint as tax_paise,false as under_review
    from public.billing_subscription_payments p where p.subscription_id=subscription.id
    union all
    select 'manual:'||r.id,'manual_recharge',
      case when r.status='paid' then 'paid' when r.review_required or r.status='review' then 'review' else 'pending' end,
      case when r.status='paid' then r.paid_at else r.created_at end,r.total_paise,r.currency,
      null,null,null,r.credit_units,r.net_paise,r.tax_paise,r.review_required and r.status='paid'
    from public.ai_wallet_recharges r
    where r.brand_id=p_brand and r.currency=subscription.currency
      and (r.status in ('intent','order_created','review')
        or (r.status='paid' and r.provider_payment_id is not null and r.paid_at is not null))
    union all
    select 'automatic:'||a.id,'auto_recharge','paid',a.completed_at,a.total_paise,a.currency,
      null,null,null,null,a.net_paise,a.tax_paise,
      a.financial_review_at is not null and a.financial_resolved_at is null
    from public.ai_wallet_auto_topup_reservations a
    join public.ai_usage_cycles c on c.id=a.cycle_id and c.brand_id=a.brand_id and c.subscription_id=subscription.id
    where a.brand_id=p_brand and a.currency=subscription.currency and a.completed_at is not null
      and a.provider_payment_id is not null
    union all
    select 'subscription_refund:'||f.provider_refund_id,'subscription_refund','refunded',f.recorded_at,f.amount_paise,
      f.currency,null,null,null,null,null,null,false
    from public.billing_subscription_payments p
    join public.billing_subscription_refund_events f on f.payment_id=p.payment_id and f.currency=subscription.currency
    where p.subscription_id=subscription.id
    union all
    select 'manual_refund:'||f.provider_refund_id,
      case when r.status='refunded' then 'uncredited_recharge_refund' else 'manual_recharge_refund' end,
      'refunded',f.recorded_at,f.amount_paise,f.currency,null,null,null,r.credit_units,null,null,false
    from public.ai_wallet_recharges r
    join public.ai_wallet_refund_events f on f.recharge_id=r.id
      and f.provider_payment_id=r.provider_payment_id and f.currency=r.currency
    where r.brand_id=p_brand and r.currency=subscription.currency and r.status in ('paid','refunded')
    union all
    select 'auto_refund:'||f.provider_id,'auto_recharge_refund','refunded',f.recorded_at,f.amount_paise,f.currency,
      null,null,null,null,null,null,false
    from public.ai_wallet_auto_topup_reservations a
    join public.ai_usage_cycles c on c.id=a.cycle_id and c.brand_id=a.brand_id and c.subscription_id=subscription.id
    join public.ai_wallet_auto_topup_adjustments f on f.reservation_id=a.id
      and f.provider_payment_id=a.provider_payment_id and f.currency=a.currency and f.kind='refund'
    where a.brand_id=p_brand and a.currency=subscription.currency and a.completed_at is not null
  ), page as (
    select * from entries
    where occurred_at<=now() and (p_before_at is null or (occurred_at,id)<(p_before_at,p_before_id))
    order by occurred_at desc,id desc limit 26
  )
  select jsonb_build_object('entries',coalesce(jsonb_agg(jsonb_build_object(
    'id',id,'kind',kind,'status',status,'occurredAt',occurred_at,'amountMinor',amount_paise::text,
    'currency',currency,'invoiceId',invoice_id,'periodStart',period_start,'periodEnd',period_end,
    'credits',public.format_usage_credits(credit_units),'netMinor',net_paise::text,'taxMinor',tax_paise::text,
    'underReview',under_review
  ) order by occurred_at desc,id desc),'[]'::jsonb)) into history from page;
  return history;
end;
$$;
revoke all on function public.read_customer_credit_billing_history(text,text,timestamptz,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_customer_credit_billing_history(text,text,timestamptz,text) to service_role;
