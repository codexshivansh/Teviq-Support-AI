-- These eligibility functions only read data. Share the calling statement's
-- snapshot so eligibility, counters and caps describe the same wallet state.
alter function public.billing_channel_allowed(text,text) stable;
alter function public.billing_grace_eligible(text,text) stable;

create function public.read_wallet_summary_snapshot(p_brand text, p_actor text, p_team_scope boolean)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  usage_cycle public.ai_usage_cycles%rowtype;
  account public.ai_credit_accounts%rowtype;
  policy public.ai_spending_policies%rowtype;
  capacity_cycle_id uuid;
  spending_capacity jsonb;
  cycle_details jsonb;
  current_time_at timestamptz := now();
  active boolean;
  paid boolean;
  grace boolean;
begin
  select * into subscription from public.billing_subscriptions
    where brand_id = p_brand
      and case when p_team_scope then public.workspace_team_role(p_actor, p_brand) = 'owner'
               when not p_team_scope then owner_user_id = p_actor end;
  if not found then return null; end if;

  usage_cycle := (
    select c from public.ai_usage_cycles c
    where c.brand_id = p_brand and c.period_start <= current_time_at and c.period_end > current_time_at
  );
  active := usage_cycle.id is not null and exists (
    select from unnest(array['widget','whatsapp','instagram']) as channel(name)
    where public.billing_channel_allowed(p_brand, channel.name)
  );
  paid := subscription.paid_until is not null and subscription.paid_until > current_time_at;
  grace := not active and subscription.paid_until is not null
    and subscription.paid_until <= current_time_at
    and current_time_at < subscription.paid_until + interval '48 hours'
    and exists (
      select from unnest(array['widget','whatsapp','instagram']) as channel(name)
      where public.billing_grace_eligible(p_brand, channel.name)
    );

  select * into account from public.ai_credit_accounts where brand_id = p_brand;
  select * into policy from public.ai_spending_policies where brand_id = p_brand;

  if active then
    capacity_cycle_id := usage_cycle.id;
    cycle_details := jsonb_build_object(
      'id', usage_cycle.id, 'startAt', usage_cycle.period_start, 'endAt', usage_cycle.period_end,
      'kind', usage_cycle.cycle_kind, 'includedAllowance', usage_cycle.included_allowance::text,
      'includedUsed', usage_cycle.included_used::text, 'includedReserved', usage_cycle.included_reserved::text,
      'includedRemaining', (usage_cycle.included_allowance - usage_cycle.included_used - usage_cycle.included_reserved)::text
    );
  end if;
  if grace and policy.cycle_cap_subpaise is not null then
    capacity_cycle_id := (
      select c.id from public.ai_usage_cycles c
      where c.brand_id = p_brand and c.subscription_id = subscription.id
        and c.cycle_kind = 'paid' and c.period_end = subscription.paid_until
    );
  end if;
  if (paid or grace) and (policy.daily_cap_subpaise is not null or policy.cycle_cap_subpaise is not null) then
    select jsonb_build_object(
      'dailyRemainingSubpaise', capacity.daily_remaining::text,
      'cycleRemainingSubpaise', capacity.cycle_remaining::text,
      'dailyResetAt', capacity.daily_reset_at
    ) into spending_capacity
    from public.wallet_spending_capacity(p_brand, capacity_cycle_id) capacity;
  end if;

  return jsonb_build_object(
    'planId', subscription.plan_version,
    'mode', case when active then 'active' when grace then 'grace' else 'inactive' end,
    'graceEndsAt', case when grace then subscription.paid_until + interval '48 hours' end,
    'prepaidUsageEligible', paid or grace,
    'cycle', cycle_details,
    'balance', jsonb_build_object(
      'availableSubpaise', coalesce(account.available_subpaise, 0)::text,
      'reservedSubpaise', coalesce(account.reserved_subpaise, 0)::text
    ),
    'prepaidSpendHold', exists (
      select from public.ai_wallet_recharges recharge
      where recharge.brand_id = p_brand and recharge.status = 'paid' and recharge.review_required
    ),
    'spendingCapacity', spending_capacity,
    'spendingCaps', jsonb_build_object(
      'dailyCapSubpaise', policy.daily_cap_subpaise::text, 'cycleCapSubpaise', policy.cycle_cap_subpaise::text,
      'businessTimezone', coalesce(policy.business_timezone, 'Asia/Kolkata'), 'updatedAt', policy.updated_at
    ),
    'usageAlerts', coalesce((
      select jsonb_agg(to_jsonb(alert) order by alert.created_at desc, alert.threshold_percent desc nulls last, alert.id desc)
      from public.recent_wallet_usage_alerts(p_brand, subscription.owner_user_id) alert
    ), '[]'::jsonb),
    'transactions', coalesce((
      select jsonb_agg(to_jsonb(entry) order by entry.created_at desc, entry.id desc)
      from (
        select l.id, l.entry_type, l.amount_subpaise::text, l.reference, l.created_at
        from public.ai_credit_ledger l where l.brand_id = p_brand
        order by l.created_at desc, l.id desc limit 50
      ) entry
    ), '[]'::jsonb),
    'recharges', coalesce((
      select jsonb_agg(to_jsonb(recharge) order by recharge.created_at desc, recharge.id desc)
      from (
        select r.id, r.net_paise::text, r.tax_paise::text, r.total_paise::text,
          r.status, r.review_required, r.created_at, r.paid_at, r.uncredited_refunded_at
        from public.ai_wallet_recharges r where r.brand_id = p_brand
        order by r.created_at desc, r.id desc limit 20
      ) recharge
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.read_wallet_summary_snapshot(text,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.read_wallet_summary_snapshot(text,text,boolean) to service_role;
