-- JSON exposes exact decimal credit strings. Internal units and provider
-- references stay within the service and ledger boundaries.
create function public.format_usage_credits(p_units numeric)
returns text language sql immutable strict set search_path = '' as $$
  select trim_scale(p_units / 1000)::text;
$$;
revoke all on function public.format_usage_credits(numeric) from public,anon,authenticated,service_role;

create function public.read_customer_credit_balance(p_brand text,p_actor text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  c public.ai_usage_cycles%rowtype;
  mode text;
  includes_credits boolean;
  recharge_eligible boolean;
  under_review boolean;
  stored numeric;
  reserved numeric;
  pending_included numeric;
  used_purchased numeric;
  spendable numeric;
  active_included bigint := 0;
begin
  select * into s from public.billing_subscriptions
    where brand_id=p_brand and plan_version='credit-subscription-inr-v1'
      and public.workspace_team_role(p_actor,p_brand)='owner';
  if not found then return null; end if;

  select * into c from public.ai_usage_cycles
    where brand_id=p_brand and subscription_id=s.id and period_start<=now() and period_end>now()
      and (cycle_kind='trial' or exists (
        select from public.billing_subscription_payments p
        where p.subscription_id=s.id and p.payment_id=ai_usage_cycles.source_payment_id
          and p.period_start=ai_usage_cycles.period_start and p.period_end=ai_usage_cycles.period_end
      ));
  includes_credits := c.id is not null and exists (
    select from unnest(array['widget','whatsapp','instagram']) channel(name)
    where public.billing_channel_allowed(p_brand,channel.name)
  );
  if includes_credits then
    mode := case when c.cycle_kind='paid' then 'paid' else 'trial' end;
    active_included := c.included_allowance-c.included_used-c.included_reserved;
  elsif exists (select from unnest(array['widget','whatsapp','instagram']) channel(name)
    where public.billing_grace_eligible(p_brand,channel.name)) then
    mode := 'grace';
  else
    mode := 'inactive';
  end if;

  recharge_eligible := (mode in ('paid','grace')) and not (
    s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
  );
  under_review := exists (select from public.ai_wallet_recharges
    where brand_id=p_brand and status='paid' and review_required);
  select coalesce(sum(l.available_units),0),coalesce(sum(l.held_units),0)
    into stored,reserved
    from public.ai_wallet_recharges r join public.ai_purchased_credit_lots l on r.id=l.recharge_id
    where r.brand_id=p_brand and r.status='paid' and r.refund_reversed_at is null;

  select coalesce(sum(included_reserved),0) into pending_included
    from public.ai_wallet_reservations where brand_id=p_brand and purchased_units_reserved is not null
      and status in ('reserved','unknown');
  if includes_credits then
    select coalesce(sum(prepaid_tokens_used),0) into used_purchased
      from public.ai_wallet_reservations where brand_id=p_brand and cycle_id=c.id and status='settled'
        and purchased_units_reserved is not null and not grace_reservation;
  end if;
  spendable := case when recharge_eligible and not under_review then stored else 0 end;

  return jsonb_build_object(
    'mode',mode,
    'totalAvailableCredits',public.format_usage_credits(active_included+spendable),
    'includedCredits',case when includes_credits then jsonb_build_object(
      'allowance',public.format_usage_credits(c.included_allowance),
      'used',public.format_usage_credits(c.included_used),
      'reserved',public.format_usage_credits(c.included_reserved),
      'available',public.format_usage_credits(active_included),
      'purchasedUsed',public.format_usage_credits(used_purchased),
      'startsAt',c.period_start,'endsAt',c.period_end
    ) end,
    'purchasedCredits',jsonb_build_object(
      'available',public.format_usage_credits(spendable),
      'reserved',public.format_usage_credits(reserved),
      'onHold',public.format_usage_credits(case when under_review then stored else 0 end),
      'retained',public.format_usage_credits(case when not recharge_eligible and not under_review then stored else 0 end)
    ),
    'reservedCredits',public.format_usage_credits(pending_included+reserved),
    'paymentReview',under_review,
    'rechargeEligible',recharge_eligible,
    'pendingRechargeId',(
      select r.id from public.ai_wallet_recharges r
      where r.brand_id=p_brand and r.credit_units is not null and r.status in ('intent','order_created')
    ),
    'paidThrough',s.paid_until,
    'graceEndsAt',case when mode='grace' then s.paid_until+interval '48 hours' end,
    'billingHistory',coalesce((
      select jsonb_agg(to_jsonb(history) order by occurred_at desc,kind)
      from (
        select * from (
          select 'subscription' as kind,'paid' as status,coalesce(p.provider_paid_at,p.created_at) as occurred_at,
            p.amount_paise::text as amount_paise,s.currency,null::text as credits,
            null::text as net_paise,null::text as tax_paise
          from public.billing_subscription_payments p where p.subscription_id=s.id
          order by p.created_at desc,p.payment_id desc limit 25
        ) subscriptions
        union all
        select * from (
          select 'recharge' as kind,case when r.review_required then 'review'
            when r.status='refunded' or r.refund_reversed_at is not null then 'refunded'
            when r.status='paid' then 'paid' else 'pending' end as status,
            coalesce(r.refund_reversed_at,r.uncredited_refunded_at,r.paid_at,r.created_at) as occurred_at,
            r.total_paise::text as amount_paise,r.currency,public.format_usage_credits(r.credit_units) as credits,
            r.net_paise::text as net_paise,r.tax_paise::text as tax_paise
          from public.ai_wallet_recharges r where r.brand_id=p_brand and r.credit_units is not null
          order by r.created_at desc,r.id desc limit 25
        ) recharges
        order by occurred_at desc,kind limit 25
      ) history
    ),'[]'::jsonb)
  );
end;
$$;
revoke all on function public.read_customer_credit_balance(text,text) from public,anon,authenticated,service_role;
grant execute on function public.read_customer_credit_balance(text,text) to service_role;

create function public.read_customer_credit_usage(p_brand text,p_actor text,p_from date,p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  report jsonb;
  consistent boolean;
begin
  if p_from is null or p_to is null or not isfinite(p_from) or not isfinite(p_to)
    or p_to-p_from not between 0 and 92 then raise exception 'invalid_date_range'; end if;
  if not exists (select from public.billing_subscriptions
    where brand_id=p_brand and plan_version='credit-subscription-inr-v1'
      and public.workspace_team_role(p_actor,p_brand)='owner') then return null; end if;

  with requests as (
    select (r.created_at at time zone 'Asia/Kolkata')::date as day,r.channel,r.status,r.actual_tokens as units,
      r.included_tokens_used as included,r.prepaid_tokens_used as purchased,
      case when r.status='settled' then e.status='completed' and r.actual_tokens=e.total_tokens
          and r.included_tokens_used+r.prepaid_tokens_used=r.actual_tokens
        else e.status=r.status end as matches
    from public.ai_wallet_reservations r
    left join public.ai_usage_events e on e.id=r.id and e.brand_id=r.brand_id and e.channel=r.channel
    where r.brand_id=p_brand and r.purchased_units_reserved is not null
      and r.created_at >= (p_from::timestamp at time zone 'Asia/Kolkata')
      and r.created_at < ((p_to+1)::timestamp at time zone 'Asia/Kolkata')
  ), by_day as (
    select day,coalesce(sum(units) filter (where status='settled'),0) as units,
      count(*) filter (where status='settled') as completed
    from requests group by day
  )
  select coalesce(bool_and(coalesce(matches,false)),true),
    jsonb_build_object(
      'from',to_char(p_from,'YYYY-MM-DD'),'to',to_char(p_to,'YYYY-MM-DD'),
      'consumedCredits',public.format_usage_credits(coalesce(sum(units) filter (where status='settled'),0)),
      'includedCredits',public.format_usage_credits(coalesce(sum(included) filter (where status='settled'),0)),
      'purchasedCredits',public.format_usage_credits(coalesce(sum(purchased) filter (where status='settled'),0)),
      'completedRequests',count(*) filter (where status='settled'),
      'pendingRequests',count(*) filter (where status in ('reserved','unknown')),
      'channels',jsonb_build_object(
        'website',public.format_usage_credits(coalesce(sum(units) filter (where status='settled' and channel='widget'),0)),
        'whatsapp',public.format_usage_credits(coalesce(sum(units) filter (where status='settled' and channel='whatsapp'),0)),
        'instagram',public.format_usage_credits(coalesce(sum(units) filter (where status='settled' and channel='instagram'),0))
      ),
      'daily',coalesce((select jsonb_agg(jsonb_build_object('day',to_char(day,'YYYY-MM-DD'),
        'credits',public.format_usage_credits(units)) order by day) from by_day where completed>0),'[]'::jsonb)
    )
  into consistent,report from requests;
  if not consistent then raise exception 'inconsistent_credit_usage'; end if;
  return report;
end;
$$;
revoke all on function public.read_customer_credit_usage(text,text,date,date) from public,anon,authenticated,service_role;
grant execute on function public.read_customer_credit_usage(text,text,date,date) to service_role;
