-- Run inside a rollback transaction. Provider IDs are synthetic.
do $$
<<fixture>>
declare
  suffix constant text := replace(gen_random_uuid()::text, '-', '');
  brand constant text := 'qa-channel-grace-' || suffix;
  owner_id constant text := 'qa-channel-owner-' || suffix;
  provider constant text := 'sub_ChannelGrace' || suffix;
  source_payment constant text := 'pay_ChannelGrace' || suffix;
  subscription uuid := gen_random_uuid();
  started_at constant timestamptz := date_trunc('second', now()) - interval '31 days';
  paid_until timestamptz := date_trunc('second', now()) + interval '1 day';
  country_timezone constant text := 'Asia/Kolkata';
  channel text;
  usage_id uuid := gen_random_uuid();
begin
  if has_function_privilege('anon','public.billing_automated_channel_access(text,text,bigint)','execute')
    or has_function_privilege('authenticated','public.billing_automated_channel_access(text,text,bigint)','execute')
    or not has_function_privilege('service_role','public.billing_automated_channel_access(text,text,bigint)','execute')
  then raise exception 'Unexpected automated channel access grants'; end if;
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Synthetic channel grace proof','Fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
    trial_started_at,trial_ends_at,access_started_at,consent_version)
  values(subscription,brand,owner_id,'growth-test-v1','plan_ChannelGrace',provider,
    'active',319900,'INR','["widget","whatsapp","instagram"]',30,30000,started_at-interval '78 hours',
    started_at,started_at-interval '72 hours','synthetic-channel-grace');
  perform public.apply_subscription_payment_with_usage_cycle(subscription,provider,source_payment,
    'inv_ChannelGrace' || suffix,319900,'INR',started_at,paid_until,started_at);

  set local role service_role;
  if public.billing_automated_channel_access(brand,'widget',199) <> 'allowed'
    or public.billing_automated_channel_access(brand,'whatsapp',199) <> 'allowed'
    or public.billing_automated_channel_access(brand || '-foreign','whatsapp',199) <> 'channel_not_in_plan'
  then raise exception 'Paid access or tenant isolation failed'; end if;
  reset role;

  paid_until := date_trunc('second', now()) - interval '1 hour';
  update public.billing_subscriptions s set paid_until=fixture.paid_until,provider_status='pending' where s.id=subscription;
  update public.billing_subscription_payments p set period_end=fixture.paid_until where p.payment_id=source_payment;
  update public.ai_usage_cycles c set period_end=fixture.paid_until where c.brand_id=brand;
  update public.ai_trial_limits l set ends_at=fixture.paid_until where l.brand_id=brand;

  set local role service_role;
  if public.billing_automated_channel_access(brand,'instagram',null) <> 'channel_not_in_plan'
  then raise exception 'Unverified failure admitted a reply'; end if;
  if not public.record_billing_renewal_observation(subscription,provider,paid_until,'pending',clock_timestamp())
  then raise exception 'Could not record failure evidence fixture'; end if;
  perform public.post_wallet_credit(gen_random_uuid(),brand,'synthetic-channel-grace-hold:' || suffix,1000);
  if public.reserve_funded_ai_usage(usage_id,brand,'widget','model',5,100000,199000000) <> 'allowed'
    or public.billing_automated_channel_access(brand,'widget',199) <> 'insufficient_credit'
  then raise exception 'A temporary hold must stop new work'; end if;
  reset role;
  if exists (select 1 from public.ai_wallet_usage_alerts a where a.brand_id=brand and a.kind='insufficient_credit')
  then raise exception 'A temporary hold must not record an insufficient-credit alert'; end if;
  set local role service_role;
  perform public.settle_funded_ai_usage(usage_id,4,1,5);
  foreach channel in array array['widget','whatsapp','instagram']
  loop
    if public.billing_automated_channel_access(brand,channel,199) <> 'insufficient_credit'
    then raise exception 'Unfunded % work was admitted', channel; end if;
  end loop;
  perform public.post_wallet_credit(gen_random_uuid(),brand,'synthetic-channel-grace:' || suffix,1000);
  if public.billing_automated_channel_access(brand,'widget',199) <> 'allowed'
    or public.billing_automated_channel_access(brand,'whatsapp',199) <> 'allowed'
    or public.billing_automated_channel_access(brand,'instagram',199) <> 'allowed'
  then raise exception 'Funded grace should allow both channels'; end if;
  perform public.update_ai_spending_caps(brand,owner_id,198,null,country_timezone);
  if public.billing_automated_channel_access(brand,'widget',199) <> 'daily_spending_cap'
    or public.billing_automated_channel_access(brand,'widget',null) <> 'allowed'
    or public.billing_automated_channel_access(brand,'whatsapp',199) <> 'daily_spending_cap'
    or public.billing_automated_channel_access(brand,'whatsapp',null) <> 'allowed'
  then raise exception 'Daily cap must stop generation while retaining delivery entitlement'; end if;
  perform public.update_ai_spending_caps(brand,owner_id,null,198,country_timezone);
  if public.billing_automated_channel_access(brand,'instagram',199) <> 'cycle_spending_cap'
    or public.billing_automated_channel_access(brand,'instagram',null) <> 'allowed'
  then raise exception 'Cycle cap must stop generation while retaining delivery entitlement'; end if;
  if public.billing_automated_channel_access(brand,'widget',199) <> 'cycle_spending_cap'
  then raise exception 'The cycle cap must also block Website automation'; end if;
  reset role;
  if (select count(*) from public.ai_wallet_usage_alerts a where a.brand_id=brand
      and a.kind in ('insufficient_credit','daily_spending_cap','cycle_spending_cap')) <> 3
  then raise exception 'Funding alerts must be recorded once across channels'; end if;

  paid_until := now() - interval '48 hours';
  update public.billing_subscriptions s set paid_until=fixture.paid_until where s.id=subscription;
  update public.billing_subscription_payments p set period_end=fixture.paid_until where p.payment_id=source_payment;
  update public.ai_usage_cycles c set period_end=fixture.paid_until where c.brand_id=brand;
  -- A stale access projection cannot extend the verified paid or grace boundary.
  update public.ai_trial_limits l set ends_at=now()+interval '1 hour' where l.brand_id=brand;
  set local role service_role;
  if not public.record_billing_renewal_observation(subscription,provider,paid_until,'pending',clock_timestamp())
    or public.billing_automated_channel_access(brand,'widget',199) <> 'channel_not_in_plan'
    or public.billing_automated_channel_access(brand,'widget',null) <> 'channel_not_in_plan'
    or public.billing_automated_channel_access(brand,'whatsapp',199) <> 'channel_not_in_plan'
    or public.billing_automated_channel_access(brand,'instagram',null) <> 'channel_not_in_plan'
  then raise exception 'Expired grace admitted generation or delivery'; end if;
  reset role;
end $$;
