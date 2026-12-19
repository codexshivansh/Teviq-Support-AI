begin;

do $$
<<fixture>>
declare
  suffix constant text := replace(gen_random_uuid()::text,'-','');
  brand constant text := 'qa-funded-dispatch-' || suffix;
  owner_id constant text := 'qa-funded-dispatch-owner-' || suffix;
  provider constant text := 'sub_Dispatch' || suffix;
  payment constant text := 'pay_Dispatch' || suffix;
  subscription constant uuid := gen_random_uuid();
  worker constant uuid := gen_random_uuid();
  started_at constant timestamptz := date_trunc('second',now()) - interval '31 days';
  paid_until timestamptz := date_trunc('second',now()) + interval '1 day';
  channel_name text;
  event_id bigint;
  lease_cutoff timestamptz;
  grace_cutoff timestamptz;
  deadline timestamptz;
begin
  if has_function_privilege('anon','public.authorize_funded_channel_send(bigint,uuid)','execute')
    or has_function_privilege('authenticated','public.authorize_funded_channel_send(bigint,uuid)','execute')
    or not has_function_privilege('service_role','public.authorize_funded_channel_send(bigint,uuid)','execute')
    or has_function_privilege('anon','public.funded_reply_delivery_deadline(text,text)','execute')
    or has_function_privilege('authenticated','public.funded_reply_delivery_deadline(text,text)','execute')
    or not has_function_privilege('service_role','public.funded_reply_delivery_deadline(text,text)','execute')
  then raise exception 'Unexpected funded dispatch grants'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values(brand,'Synthetic funded send','Fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,trial_started_at,trial_ends_at,
    access_started_at,consent_version)
  values(subscription,brand,owner_id,'growth-test-v1','plan_Dispatch',provider,
    'active',319900,'INR','["widget","whatsapp","instagram"]',30,30000,started_at-interval '78 hours',
    started_at,started_at-interval '72 hours','synthetic-funded-dispatch');
  perform public.apply_subscription_payment_with_usage_cycle(subscription,provider,payment,'inv_Dispatch'||suffix,
    319900,'INR',started_at,paid_until,started_at);

  set local role service_role;
  lease_cutoff := clock_timestamp()+interval '5 minutes';
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
    status,worker_id,lease_until,reply)
  values('whatsapp',brand,brand||'-active',brand,'recipient','Question',clock_timestamp(),
    'ready',worker,lease_cutoff,'Saved reply')
  returning id into event_id;
  if public.authorize_funded_channel_send(event_id,gen_random_uuid()) is not null
    or not exists(select from public.channel_message_inbox where id=event_id and status='ready') then
    raise exception 'Another worker changed the saved reply';
  end if;
  deadline := public.authorize_funded_channel_send(event_id,worker);
  if deadline is distinct from lease_cutoff
    or not exists(select from public.channel_message_inbox where id=event_id and status='sending' and reply='Saved reply')
    or public.authorize_funded_channel_send(event_id,worker) is not null then
    raise exception 'Paid delivery was not claimed exactly once';
  end if;

  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
    status,worker_id,lease_until,reply)
  values('instagram',brand,brand||'-window',brand,'recipient','Question',clock_timestamp()-interval '23 hours'+interval '80 ms',
    'ready',worker,clock_timestamp()+interval '5 minutes','Saved reply')
  returning id into event_id;
  perform pg_sleep(0.11);
  deadline := public.authorize_funded_channel_send(event_id,worker);
  if deadline is not null
    or not exists(select from public.channel_message_inbox where id=event_id and status='needs_review'
       and error_code='reply_window_requires_review' and reply='Saved reply') then
    raise exception 'Reply window was not checked after the wall-clock deadline';
  end if;

  perform public.set_conversation_handoff(brand,'instagram','human',owner_id,true);
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
    status,worker_id,lease_until,reply)
  values('instagram',brand,brand||'-paused',brand,'human','Question',clock_timestamp(),
    'ready',worker,clock_timestamp()+interval '5 minutes','Saved reply')
  returning id into event_id;
  deadline := public.authorize_funded_channel_send(event_id,worker);
  if deadline is not null
    or not exists(select from public.channel_message_inbox where id=event_id and status='needs_review'
       and error_code='human_takeover') then
    raise exception 'Human takeover did not block the send';
  end if;
  reset role;

  paid_until := date_trunc('second',now()) - interval '1 hour';
  update public.billing_subscriptions s set paid_until=fixture.paid_until,provider_status='pending' where id=subscription;
  update public.billing_subscription_payments p set period_end=fixture.paid_until where p.payment_id=payment;
  update public.ai_usage_cycles c set period_end=fixture.paid_until where c.brand_id=brand;
  update public.ai_trial_limits l set ends_at=fixture.paid_until where l.brand_id=brand;

  set local role service_role;
  foreach channel_name in array array['whatsapp','instagram'] loop
    insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
      status,worker_id,lease_until,reply)
    values(channel_name,brand,brand||'-before-verification',brand,'recipient','Question',clock_timestamp(),
      'ready',worker,clock_timestamp()+interval '5 minutes','Saved reply')
    returning id into event_id;
    deadline := public.authorize_funded_channel_send(event_id,worker);
    if deadline is not null
      or not exists(select from public.channel_message_inbox where id=event_id and status='needs_review'
         and error_code='channel_not_in_plan') then
      raise exception 'Unverified renewal failure admitted a % reply', channel_name;
    end if;
  end loop;
  if not public.record_billing_renewal_observation(subscription,provider,paid_until,'pending',clock_timestamp()) then
    raise exception 'Could not record the failed renewal';
  end if;
  foreach channel_name in array array['whatsapp','instagram'] loop
    insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
      status,worker_id,lease_until,reply)
    values(channel_name,brand,brand||'-verified',brand,'recipient','Question',clock_timestamp(),
      'ready',worker,clock_timestamp()+interval '5 minutes','Saved reply')
    returning id into event_id;
    deadline := public.authorize_funded_channel_send(event_id,worker);
    if public.billing_automated_channel_access(brand,channel_name,199) <> 'insufficient_credit'
      or deadline is null
      or not exists(select from public.channel_message_inbox where id=event_id and status='sending') then
      raise exception 'Saved % reply was charged again or new autofunded work was admitted', channel_name;
    end if;
  end loop;
  reset role;

  -- Leave the transaction timestamp on the grace side of the wall-clock cutoff.
  grace_cutoff := clock_timestamp()+interval '120 ms';
  paid_until := grace_cutoff-interval '48 hours';
  update public.billing_subscriptions s set paid_until=fixture.paid_until,provider_status='pending' where id=subscription;
  update public.billing_subscription_payments p set period_end=fixture.paid_until where p.payment_id=payment;
  update public.ai_usage_cycles c set period_end=fixture.paid_until where c.brand_id=brand;
  update public.ai_trial_limits l set ends_at=fixture.paid_until where l.brand_id=brand;

  set local role service_role;
  if not public.record_billing_renewal_observation(subscription,provider,paid_until,'pending',now()-interval '1 second') then
    raise exception 'Unable to record the near-expiry failure fixture';
  end if;
  perform pg_sleep(0.15);
  foreach channel_name in array array['whatsapp','instagram'] loop
    insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,
      status,worker_id,lease_until,reply)
    values(channel_name,brand,brand||'-expired-grace',brand,'recipient','Question',clock_timestamp(),
      'ready',worker,clock_timestamp()+interval '5 minutes','Saved reply')
    returning id into event_id;
    deadline := public.authorize_funded_channel_send(event_id,worker);
    if public.billing_automated_channel_access(brand,channel_name,null) <> 'allowed'
      or deadline is not null
      or not exists(select from public.channel_message_inbox where id=event_id and status='needs_review'
         and error_code='channel_not_in_plan') then
      raise exception 'Elapsed grace was not rejected at % dispatch', channel_name;
    end if;
  end loop;
  if public.funded_reply_delivery_deadline(brand,'widget') is not null then
    raise exception 'Elapsed grace returned a Website reply deadline';
  end if;
  reset role;
end;
$$;

rollback;
