do $test$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  workspace text := 'qa-credit-paid-safety-'||tag;
  owner text := 'user_PaidDailySafety'||tag;
  subscription uuid := gen_random_uuid();
  mandate text := 'sub_PaidDailySafety'||tag;
  today date := (now() at time zone 'Asia/Kolkata')::date;
  paid_from timestamptz := (today-27)::timestamp at time zone 'Asia/Kolkata';
  paid_until timestamptz := (today+1)::timestamp at time zone 'Asia/Kolkata';
  prior_period_start timestamptz := (today-55)::timestamp at time zone 'Asia/Kolkata';
  checkout uuid := gen_random_uuid();
  usage_id uuid;
  reserve_result text;
  chosen_channel text;
  cycle_id uuid;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(workspace,'Credit paid safety QA','fashion','en',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
    values(workspace,owner,owner);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
    access_started_at,provider_start_at,provider_status,credit_trial_units,credit_paid_daily_safety_units)
  values(subscription,workspace,owner,'credit-subscription-inr-v1','plan_PaidDailySafety',mandate,99900,'INR',
    '["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',
    prior_period_start-interval '78 hours',prior_period_start,prior_period_start-interval '74 hours',
    prior_period_start,'active',27000,36000);

  set local role service_role;
  if public.apply_subscription_payment_with_usage_cycle(subscription,mandate,'pay_PriorDailySafety'||tag,
      'inv_PriorDailySafety'||tag,99900,'INR',prior_period_start,paid_from,prior_period_start) is distinct from 'paid' then
    raise exception 'The predecessor paid cycle did not verify';
  end if;
  if public.apply_subscription_payment_with_usage_cycle(subscription,mandate,'pay_PaidDailySafety'||tag,
      'inv_PaidDailySafety'||tag,99900,'INR',paid_from,paid_until,paid_from) is distinct from 'paid' then
    raise exception 'Paid safety requires a verified funded cycle';
  end if;
  reset role;
  if not exists (select from public.ai_trial_limits where brand_id=workspace and access_mode='paid'
    and enabled and not no_cap and max_tokens_per_day=36000 and max_calls_per_day=30) then
    raise exception 'The paid daily safety guard did not apply while retaining the calls limit';
  end if;
  select id into strict cycle_id from public.ai_usage_cycles
    where subscription_id=subscription and cycle_kind='paid' and period_start=paid_from;

  -- Simulate elapsed IST usage dates after settling each group. All admission
  -- and settlement calls use the live funded RPC and share one exact paid cycle.
  for days_ago in reverse 27..0 loop
    for request_number in 1..(case when days_ago=0 then 7 else 9 end) loop
      usage_id := gen_random_uuid();
      chosen_channel := (array['widget','whatsapp','instagram'])[(request_number-1)%3+1];
      reserve_result := public.reserve_funded_ai_usage(usage_id,workspace,chosen_channel,'openai/gpt-oss-20b',
        4000,1000000,199000000);
      if reserve_result is distinct from 'allowed'
        or public.settle_funded_ai_usage(usage_id,3000,1000,4000) is distinct from 'settled' then
        raise exception 'A funded request within the cycle and safety limit did not settle: %',reserve_result;
      end if;
    end loop;
    if days_ago>0 then
      if public.reserve_funded_ai_usage(gen_random_uuid(),workspace,'widget','openai/gpt-oss-20b',
          1,1000000,199000000) is distinct from 'brand_limit' then
        raise exception 'The paid daily limit must close admission at exactly 36000 units';
      end if;
      update public.ai_usage_events set usage_day=today-days_ago,
        created_at=(today-days_ago)::timestamp at time zone 'Asia/Kolkata'
        where brand_id=workspace and usage_day=today;
    end if;
  end loop;
  if not exists(select from public.ai_usage_cycles where id=cycle_id
    and included_allowance=1000000 and included_used=1000000 and included_reserved=0) then
    raise exception 'The shortest paid cycle did not allow all 1000 included credits';
  end if;
  usage_id := gen_random_uuid();
  if public.reserve_funded_ai_usage(usage_id,workspace,'widget','openai/gpt-oss-20b',
      4000,1000000,199000000) is distinct from 'insufficient_credit'
    or exists(select from public.ai_usage_events where id=usage_id) then
    raise exception 'The first unfunded request must fail without consuming daily capacity';
  end if;

  if (public.reserve_workspace_owner_credit_recharge(workspace,owner,checkout,9950,1791,11741,500000,
       'credit-recharge-inr-test-v1',1800)->>'outcome') is distinct from 'reserved' then
    raise exception 'The paid safety fixture could not reserve an exact prepaid purchase';
  end if;
  update public.ai_wallet_recharges set status='order_created',provider_order_id='order_PaidDailySafety'||tag where id=checkout;
  if public.post_verified_wallet_recharge(checkout,workspace,'order_PaidDailySafety'||tag,'pay_RechargeSafety'||tag,
    11741,'INR') is distinct from 'posted' then raise exception 'The prepaid fixture could not post'; end if;

  perform public.update_workspace_owner_spending_caps(workspace,owner,null,0,'Asia/Kolkata');
  if public.reserve_funded_ai_usage(gen_random_uuid(),workspace,'whatsapp','openai/gpt-oss-20b',
      4000,1000000,199000000) is distinct from 'cycle_spending_cap' then
    raise exception 'The paid safety pilot must preserve the customer spending cap';
  end if;
  perform public.update_workspace_owner_spending_caps(workspace,owner,null,null,'Asia/Kolkata');
  for n in 1..2 loop
    usage_id := gen_random_uuid();
    if public.reserve_funded_ai_usage(usage_id,workspace,'instagram','openai/gpt-oss-20b',
        4000,1000000,199000000) is distinct from 'allowed'
      or public.settle_funded_ai_usage(usage_id,3000,1000,4000) is distinct from 'settled' then
      raise exception 'Verified purchased credits must fund usage after the included allowance';
    end if;
  end loop;
  if not exists(select from public.ai_purchased_credit_lots where recharge_id=checkout
    and available_units=492000 and held_units=0) or not exists(select from public.ai_credit_accounts
    where brand_id=workspace and available_subpaise=0 and reserved_subpaise=0)
    or public.reserve_funded_ai_usage(gen_random_uuid(),workspace,'widget','openai/gpt-oss-20b',
       1,1000000,199000000) is distinct from 'brand_limit' then
    raise exception 'The paid safety limit or exact purchased-credit settlement failed';
  end if;

  update public.ai_trial_limits set max_tokens_per_day=25000 where brand_id=workspace;
  if public.apply_subscription_payment_with_usage_cycle(subscription,mandate,'pay_PaidDailySafety'||tag,
      'inv_PaidDailySafety'||tag,99900,'INR',paid_from,paid_until,paid_from) is distinct from 'already_applied'
    or not exists(select from public.ai_trial_limits where brand_id=workspace and max_tokens_per_day=25000) then
    raise exception 'Payment replay must preserve a manually lowered safety guard';
  end if;
  begin
    perform public.apply_subscription_payment_with_usage_cycle(subscription,mandate,'pay_MissedDailySafety'||tag,
      'inv_MissedDailySafety'||tag,99900,'INR',prior_period_start,paid_from,prior_period_start);
    raise exception 'A second payment for the old coverage period was accepted';
  exception when others then
    if sqlerrm<>'Paid periods must be contiguous; operator review required' then raise; end if;
  end;
  if not exists(select from public.ai_trial_limits where brand_id=workspace and max_tokens_per_day=25000) then
    raise exception 'An out-of-order invoice changed the newer paid safety guard';
  end if;
end;
$test$;
