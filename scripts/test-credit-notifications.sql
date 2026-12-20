do $test$
declare
  tag text:=replace(gen_random_uuid()::text,'-','');
  brand text:='qa-credit-notifications-'||tag;
  owner_id text:='user_CreditNotices'||tag;
  subscription_id uuid:=gen_random_uuid();
  provider text:='sub_CreditNotices'||tag;
  paid_from timestamptz:=date_trunc('second',now())-interval '2 days';
  cycle uuid;
  reservation uuid:=gen_random_uuid();
  checkout uuid:=gen_random_uuid();
  lease uuid:=gen_random_uuid();
  warning_id uuid;
  prepared_id uuid;
  payload jsonb;
  attempt text;
  fingerprint text:=repeat('a',64);
  inbox text:='delivered+credit-notices@resend.dev';
begin
  if has_function_privilege('authenticated','public.read_customer_credit_notifications(text,text)','execute')
    or has_function_privilege('anon','public.update_customer_credit_notifications(text,text,boolean,boolean)','execute')
    or has_table_privilege('service_role','public.credit_billing_notification_preferences','update') then
    raise exception 'Credit notification state needs service-only function access';
  end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Credit notification QA','fashion','en',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
    values(owner_id,brand,owner_id);
  insert into public.workspace_team_members(brand_id,user_id,role,status) values(brand,owner_id||'Admin','admin','active');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
    access_started_at,provider_start_at,provider_status)
    values(subscription_id,brand,owner_id,'credit-subscription-inr-v1','plan_QaNotices',provider,99900,'INR',
      '["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',
      paid_from-interval '78 hours',paid_from,paid_from-interval '75 hours',paid_from,'active');

  set local role service_role;
  payload:=public.read_customer_credit_notifications(brand,owner_id);
  if payload is distinct from '{"usage":true,"payments":true,"events":[]}'::jsonb
    or public.read_customer_credit_notifications(brand,owner_id||'Admin') is not null
    or public.update_customer_credit_notifications(brand,owner_id||'Admin',false,false) is not null
    or public.update_customer_credit_notifications('other-'||brand,owner_id,false,false) is not null then
    raise exception 'Notification defaults or ownership scope are incorrect';
  end if;
  if public.apply_subscription_payment_with_usage_cycle(subscription_id,provider,'pay_NoticeCycle'||tag,
      'inv_NoticeCycle'||tag,99900,'INR',paid_from,paid_from+interval '1 month',paid_from) is distinct from 'paid' then
    raise exception 'Could not establish the notification test cycle';
  end if;
  payload:=public.read_customer_credit_notifications(brand,owner_id);
  if jsonb_array_length(payload->'events') is distinct from 1
    or payload #>> '{events,0,kind}' is distinct from 'credit_subscription_paid' then
    raise exception 'The verified subscription payment must appear once before usage notices';
  end if;
  reset role;

  select id into strict cycle from public.ai_usage_cycles where source_payment_id='pay_NoticeCycle'||tag;
  update public.ai_usage_cycles set included_used=749999,included_reserved=10 where id=cycle;
  if exists(select from public.ai_wallet_usage_alerts where brand_id=brand and kind<>'credit_subscription_paid') then
    raise exception 'Unsettled holds must not trigger credit notices';
  end if;
  update public.ai_usage_cycles set included_used=750000,included_reserved=0 where id=cycle;
  update public.ai_usage_cycles set included_used=900000 where id=cycle;
  if (select array_agg(threshold_percent order by threshold_percent) from public.ai_wallet_usage_alerts
    where brand_id=brand and kind='credit_included_usage') is distinct from array[75,90]::smallint[]
    or exists(select from public.ai_wallet_usage_alerts where brand_id=brand and kind='included_usage') then
    raise exception 'Credit thresholds must follow settled usage and the credit plan';
  end if;
  select id into strict warning_id from public.ai_wallet_usage_alerts where brand_id=brand and threshold_percent=75;
  update public.ai_wallet_alert_emails set next_attempt_at=clock_timestamp()+interval '2 minutes'
    where brand_id=brand and ai_wallet_alert_emails.alert_id<>warning_id;
  -- Use claim and preparation rather than treating a queued row as a send.
  if (select c.alert_id from public.claim_wallet_alert_email(brand,lease) c) is distinct from warning_id
    or public.prepare_tagged_wallet_alert_delivery(warning_id,lease,owner_id,fingerprint,fingerprint,inbox)
      is distinct from 'skipped' then
    raise exception 'A superseded usage warning should expire before delivery';
  end if;

  select id into strict prepared_id from public.ai_wallet_usage_alerts where brand_id=brand and threshold_percent=90;
  update public.ai_wallet_alert_emails set next_attempt_at=clock_timestamp()
    where ai_wallet_alert_emails.alert_id=prepared_id;
  lease:=gen_random_uuid();
  if (select c.alert_id from public.claim_wallet_alert_email(brand,lease) c) is distinct from prepared_id
    or public.prepare_tagged_wallet_alert_delivery(prepared_id,lease,owner_id||'Admin',fingerprint,fingerprint,inbox)
      is distinct from 'unavailable'
    or public.prepare_tagged_wallet_alert_delivery(prepared_id,lease,owner_id,fingerprint,fingerprint,inbox)
      is distinct from 'prepared_tagged' then
    raise exception 'Only the current owner should prepare a credit notice';
  end if;

  perform public.update_customer_credit_notifications(brand,owner_id,false,false);
  perform public.update_customer_credit_notifications(brand,owner_id,true,false);
  if public.prepare_tagged_wallet_alert_delivery(prepared_id,lease,owner_id,fingerprint,fingerprint,inbox)
    is distinct from 'needs_review' then
    raise exception 'Opt-out must not release an ambiguous email for retry after resubscription';
  end if;
  if (select status from public.ai_wallet_alert_emails where ai_wallet_alert_emails.alert_id=prepared_id)
    is distinct from 'needs_review' then raise exception 'Obsolete prepared delivery must keep its evidence'; end if;

  update public.ai_usage_cycles set included_used=999999 where id=cycle;
  attempt:=public.reserve_funded_ai_usage(reservation,brand,'instagram','openai/gpt-oss-20b',1,1000000,199000000);
  if attempt is distinct from 'allowed'
    or public.settle_funded_ai_usage(reservation,1,0,1) is distinct from 'settled' then
    raise exception 'A billable credit-plan request did not settle: %',attempt;
  end if;
  if (select count(*) from public.ai_wallet_usage_alerts where brand_id=brand and kind='credit_exhausted')<>1 then
    raise exception 'Last settled credit did not produce exactly one exhaustion alert';
  end if;

  if (public.reserve_workspace_owner_credit_recharge(brand,owner_id,checkout,9950,1791,11741,500000,
    'credit-recharge-inr-test-v1',1800)->>'outcome') is distinct from 'reserved' then
    raise exception 'Could not reserve the credit recharge test fixture';
  end if;
  update public.ai_wallet_recharges set status='order_created',provider_order_id='order_NoticeA'||tag where id=checkout;
  if exists(select from public.ai_wallet_usage_alerts where brand_id=brand and kind='credit_recharge_paid') then
    raise exception 'An unpaid order produced a payment notification';
  end if;
  if public.post_verified_wallet_recharge(checkout,brand,'order_NoticeA'||tag,'pay_NoticeA'||tag,11741,'INR')
    is distinct from 'posted' then raise exception 'Could not post a verified recharge fixture'; end if;
  if exists(select from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails e on e.alert_id=a.id
    where a.credit_recharge_id=checkout) then raise exception 'Payment opt-out did not suppress enqueue'; end if;
  perform public.update_customer_credit_notifications(brand,owner_id,true,true);
  if exists(select from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails e on e.alert_id=a.id
    where a.credit_recharge_id=checkout) then raise exception 'Opt-in backfilled an old recharge email'; end if;

  checkout:=gen_random_uuid();
  perform public.reserve_workspace_owner_credit_recharge(brand,owner_id,checkout,9950,1791,11741,500000,
    'credit-recharge-inr-test-v1',1800);
  update public.ai_wallet_recharges set status='order_created',provider_order_id='order_NoticeB'||tag where id=checkout;
  if public.post_verified_wallet_recharge(checkout,brand,'order_NoticeB'||tag,'pay_NoticeB'||tag,11741,'INR')
    is distinct from 'posted' or public.post_verified_wallet_recharge(checkout,brand,'order_NoticeB'||tag,
      'pay_NoticeB'||tag,11741,'INR') is distinct from 'already_posted' then
    raise exception 'Verified recharge replay did not converge';
  end if;
  if (select count(*) from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails e on e.alert_id=a.id
    where a.credit_recharge_id=checkout)<>1 then raise exception 'Verified recharge must have exactly one email'; end if;

  -- Recheck recovery after a payment and before handing the obsolete job to an external transport.
  select id into strict prepared_id from public.ai_wallet_usage_alerts where brand_id=brand and kind='credit_exhausted';
  lease:=gen_random_uuid();
  update public.ai_wallet_alert_emails set lease_id=lease,lease_until=clock_timestamp()+interval '1 minute'
    where ai_wallet_alert_emails.alert_id=prepared_id;
  if public.prepare_tagged_wallet_alert_delivery(prepared_id,lease,owner_id,fingerprint,fingerprint,inbox)
    is distinct from 'skipped' then raise exception 'Recovered credit balance still scheduled an exhaustion email'; end if;

  perform public.update_workspace_owner_spending_caps(brand,owner_id,null,0,'Asia/Kolkata');
  for n in 1..2 loop
    attempt:=public.reserve_funded_ai_usage(gen_random_uuid(),brand,'whatsapp','openai/gpt-oss-20b',1,1000000,199000000);
    if attempt is distinct from 'cycle_spending_cap' then raise exception 'Expected cycle cap: %',attempt; end if;
  end loop;
  if (select count(*) from public.ai_wallet_usage_alerts where brand_id=brand and kind='credit_cycle_cap')<>1 then
    raise exception 'Repeated cap denials must share one cycle notification';
  end if;
  if (public.read_customer_credit_notifications(brand,owner_id)->'events')
    @> '[{"kind":"credit_recharge_paid"},{"kind":"credit_cycle_cap"}]'::jsonb is distinct from true then
    raise exception 'Customer alert activity omitted verified events';
  end if;
end;
$test$;
