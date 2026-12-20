do $test$
declare
  tag text:=replace(gen_random_uuid()::text,'-','');
  prefix text:='qa-credit-subscription-notices-'||tag||'-';
  checked timestamptz:=date_trunc('second',clock_timestamp());
  trial_due timestamptz:=checked+interval '12 hours';
  first_due timestamptz:=checked-interval '2 days';
  previous_due timestamptz:=first_due-interval '1 month';
  sample record;
  reminder public.billing_subscriptions%rowtype;
  first_charge public.billing_subscriptions%rowtype;
  renewal public.billing_subscriptions%rowtype;
  lease uuid:=gen_random_uuid();
  event_id uuid;
  details jsonb;
  fingerprint text:=repeat('b',64);
  inbox text:='delivered+credit-lifecycle@resend.dev';
begin
  if has_function_privilege('authenticated','public.record_credit_subscription_notice(uuid,text,timestamptz,text,text)','execute')
    or has_function_privilege('anon','public.read_credit_trial_notice_terms(uuid,uuid)','execute') then
    raise exception 'Subscription notice evidence must remain service-only';
  end if;
  for sample in select * from (values
    ('Reminder',trial_due,'authenticated'),('First',first_due,'pending'),('Renewal',previous_due,'active')
  ) as fixtures(suffix,due,status)
  loop
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values(prefix||sample.suffix,'Subscription notice QA','fashion','en',true);
    insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
      values('user_'||sample.suffix||tag,prefix||sample.suffix,'user_'||sample.suffix||tag);
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
      access_started_at,provider_start_at,provider_status,last_checked_at,credit_trial_units)
    values(gen_random_uuid(),prefix||sample.suffix,'user_'||sample.suffix||tag,'credit-subscription-inr-v1',
      'plan_QaLifecycle','sub_'||sample.suffix||tag,99900,'INR','["widget","whatsapp","instagram"]',30,30000,
      'trial-autopay-2026-11-21-full-72h',sample.due-interval '78 hours',sample.due,
      sample.due-interval '74 hours',sample.due,sample.status,checked,250000);
  end loop;
  select * into strict reminder from public.billing_subscriptions where brand_id=prefix||'Reminder';
  select * into strict first_charge from public.billing_subscriptions where brand_id=prefix||'First';
  select * into strict renewal from public.billing_subscriptions where brand_id=prefix||'Renewal';
  set local role service_role;
  if public.record_credit_subscription_notice(reminder.id,reminder.provider_subscription_id,checked,'authenticated',null) then
    raise exception 'A recorded provider status by itself must not schedule a trial notice';
  end if;
  perform public.record_subscription_usage_cycle(reminder.id);
  perform public.record_subscription_usage_cycle(first_charge.id);
  perform public.record_subscription_usage_cycle(renewal.id);
  if public.record_credit_subscription_notice(reminder.id,reminder.provider_subscription_id,checked-interval '1 second','authenticated',null)
    or public.record_credit_subscription_notice(reminder.id,'sub_Other',checked,'authenticated',null)
    or not public.record_credit_subscription_notice(reminder.id,reminder.provider_subscription_id,checked,'authenticated',null)
    or public.record_credit_subscription_notice(reminder.id,reminder.provider_subscription_id,checked,'authenticated',null) then
    raise exception 'Trial reminder must require the exact verified observation and deduplicate replay';
  end if;
  select a.alert_id into strict event_id from public.claim_wallet_alert_email(reminder.brand_id,lease) a
    where a.kind='credit_trial_conversion';
  details:=public.read_credit_trial_notice_terms(event_id,lease);
  if (details->>'chargeAt')::timestamptz is distinct from trial_due or details->>'amountMinor' is distinct from '99900'
    or details->>'currency' is distinct from 'INR'
    or public.read_credit_trial_notice_terms(event_id,gen_random_uuid()) is not null then
    raise exception 'Trial notice terms must be exact and scoped to the current lease';
  end if;
  reset role;

  update public.billing_subscriptions set cancel_requested_at=checked where id=reminder.id;
  if exists(select from public.ai_wallet_usage_alerts where brand_id=reminder.brand_id and kind='credit_subscription_cancelled')
    or public.prepare_tagged_wallet_alert_delivery(event_id,lease,reminder.owner_user_id,fingerprint,fingerprint,inbox)
      is distinct from 'skipped' then
    raise exception 'Cancellation request must suppress a reminder and wait for provider confirmation';
  end if;
  update public.billing_subscriptions set provider_status='cancelled',cancelled_at=checked where id=reminder.id;
  update public.billing_subscriptions set cancelled_at=checked where id=reminder.id;
  lease:=gen_random_uuid();
  select a.alert_id into strict event_id from public.claim_wallet_alert_email(reminder.brand_id,lease) a
    where a.kind='credit_subscription_cancelled';
  if (select count(*) from public.ai_wallet_usage_alerts
      where brand_id=reminder.brand_id and kind='credit_subscription_cancelled')<>1
    or public.prepare_tagged_wallet_alert_delivery(event_id,lease,reminder.owner_user_id,fingerprint,fingerprint,inbox)
      is distinct from 'prepared_tagged' then
    raise exception 'Verified cancellation must prepare one owner-scoped notice';
  end if;

  set local role service_role;
  if public.record_credit_subscription_notice(first_charge.id,first_charge.provider_subscription_id,checked,'pending',null)
    or not public.record_credit_subscription_notice(first_charge.id,first_charge.provider_subscription_id,checked,
      'pending','inv_FailedFirst'||tag) then
    raise exception 'Initial failure requires a matched failed invoice observation';
  end if;
  lease:=gen_random_uuid();
  select a.alert_id into strict event_id from public.claim_wallet_alert_email(first_charge.brand_id,lease) a
    where a.kind='credit_subscription_payment_failed';
  if public.apply_subscription_payment_with_usage_cycle(first_charge.id,first_charge.provider_subscription_id,
      'pay_FirstNotice'||tag,'inv_FailedFirst'||tag,99900,'INR',first_due,first_due+interval '1 month',first_due)
      is distinct from 'paid'
    or public.prepare_tagged_wallet_alert_delivery(event_id,lease,first_charge.owner_user_id,fingerprint,fingerprint,inbox)
      is distinct from 'skipped' then
    raise exception 'A verified first payment must suppress a queued failure';
  end if;
  if public.apply_subscription_payment_with_usage_cycle(first_charge.id,first_charge.provider_subscription_id,
    'pay_FirstNotice'||tag,'inv_FailedFirst'||tag,99900,'INR',first_due,first_due+interval '1 month',first_due)
    is distinct from 'already_applied' then raise exception 'Expected replay-safe first payment'; end if;

  if public.apply_subscription_payment_with_usage_cycle(renewal.id,renewal.provider_subscription_id,'pay_PreviousNotice'||tag,
      'inv_PreviousNotice'||tag,99900,'INR',previous_due,first_due,previous_due) is distinct from 'paid' then
    raise exception 'Could not establish renewal predecessor';
  end if;
  reset role;
  update public.billing_subscriptions set provider_status='halted',last_checked_at=checked where id=renewal.id;
  set local role service_role;
  if not public.record_credit_subscription_notice(renewal.id,renewal.provider_subscription_id,checked,
      'halted','inv_FailedRenewal'||tag) then raise exception 'Eligible renewal failure must be recorded'; end if;
  lease:=gen_random_uuid();
  select a.alert_id into strict event_id from public.claim_wallet_alert_email(renewal.brand_id,lease) a
    where a.kind='credit_subscription_payment_failed';
  if public.prepare_tagged_wallet_alert_delivery(event_id,lease,renewal.owner_user_id,fingerprint,fingerprint,inbox)
    is distinct from 'prepared_tagged' then raise exception 'Verified renewal failure did not prepare'; end if;
  if public.apply_subscription_payment_with_usage_cycle(renewal.id,renewal.provider_subscription_id,'pay_RenewedNotice'||tag,
      'inv_FailedRenewal'||tag,99900,'INR',first_due,first_due+interval '1 month',first_due)
      is distinct from 'paid'
    or public.prepare_tagged_wallet_alert_delivery(event_id,lease,renewal.owner_user_id,fingerprint,fingerprint,inbox)
      is distinct from 'needs_review' then raise exception 'Payment after an ambiguous notice must preserve its audit'; end if;
  details:=public.read_customer_credit_notifications(renewal.brand_id,renewal.owner_user_id);
  if not details->'events' @> '[{"kind":"credit_subscription_payment_failed"},{"kind":"credit_renewal_paid"}]'::jsonb
    or public.read_customer_credit_notifications(renewal.brand_id,first_charge.owner_user_id) is not null then
    raise exception 'Renewal lifecycle activity is missing or leaked';
  end if;
  reset role;
  if (select count(*) from public.ai_wallet_usage_alerts where brand_id=first_charge.brand_id and kind='credit_subscription_paid')<>1
    or (select count(*) from public.ai_wallet_usage_alerts where brand_id=renewal.brand_id and kind='credit_renewal_paid')<>1
    or exists(select from public.ai_wallet_usage_alerts where brand_id=renewal.brand_id and kind='credit_subscription_paid') then
    raise exception 'Payment notifications must distinguish initial coverage, renewal, and prior cycles';
  end if;
end;
$test$;
