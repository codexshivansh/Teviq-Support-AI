-- Return the maximum time at which the saved reply can start delivery.
-- Keep the phase bound used by the billing decision even if work waits.
create function public.funded_reply_delivery_deadline(p_brand text, p_channel text)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare billing_end timestamptz;
begin
  if public.billing_automated_channel_access(p_brand,p_channel,null) is distinct from 'allowed' then
    return null;
  end if;

  select case when subscription.paid_until <= now()
              then subscription.paid_until + interval '48 hours'
              else least(subscription.paid_until,limits.ends_at) end
    into billing_end
  from public.billing_subscriptions subscription
  left join public.ai_trial_limits limits on limits.brand_id=subscription.brand_id
  where subscription.brand_id=p_brand;
  if not found then return 'infinity'::timestamptz; end if;
  if billing_end <= clock_timestamp() then return null; end if;
  return billing_end;
end;
$$;

revoke all on function public.funded_reply_delivery_deadline(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.funded_reply_delivery_deadline(text,text) to service_role;

-- A staged funded reply can enter sending only while its lease, delivery
-- window, conversation policy and billing entitlement allow the saved reply.
create function public.authorize_funded_channel_send(p_id bigint, p_worker_id uuid)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  event public.channel_message_inbox%rowtype;
  validated_at timestamptz;
  window_end timestamptz;
  billing_end timestamptz;
  send_before timestamptz;
  denial text;
begin
  select * into event from public.channel_message_inbox
  where id=p_id and worker_id=p_worker_id and status='ready' and length(reply)>0
  for update;
  if not found or event.lease_until is null or event.lease_until <= clock_timestamp() then
    return null;
  end if;

  window_end := event.event_at + interval '23 hours';
  if exists (
    select from public.conversation_handoffs handoff
    where handoff.brand_id=event.brand_id and handoff.channel=event.channel
      and handoff.customer_id=event.customer_id and handoff.paused
  ) then
    denial := 'human_takeover';
  else
    billing_end := public.funded_reply_delivery_deadline(event.brand_id,event.channel);
    if billing_end is null then
      denial := 'channel_not_in_plan';
    end if;
  end if;

  validated_at := clock_timestamp();
  if event.lease_until <= validated_at then return null; end if;
  if denial is null then
    if event.event_at > validated_at + interval '1 minute' or window_end <= validated_at then
      denial := 'reply_window_requires_review';
    elsif billing_end <= validated_at then
      denial := 'channel_not_in_plan';
    end if;
  end if;

  if denial is not null then
    update public.channel_message_inbox
    set status='needs_review',error_code=denial,updated_at=validated_at
    where id=event.id;
    return null;
  end if;

  send_before := least(event.lease_until,window_end,billing_end);
  update public.channel_message_inbox
  set status='sending',error_code=null,lease_until=validated_at+interval '5 minutes',updated_at=validated_at
  where id=event.id;
  return send_before;
end;
$$;

revoke all on function public.authorize_funded_channel_send(bigint,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.authorize_funded_channel_send(bigint,uuid) to service_role;
