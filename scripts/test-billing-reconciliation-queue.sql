-- Run in a rollback transaction against isolated staging or the local billing suite.
do $$
declare
  prefix constant text := 'qa-queue-' || replace(gen_random_uuid()::text, '-', '') || '-';
  reference constant text := replace(gen_random_uuid()::text, '-', '');
  trial_end constant timestamptz := date_trunc('second', now()) - interval '1 day';
  fixture text;
  archived uuid;
  replaced uuid;
  paid uuid;
  candidates text[];
  issue_candidates text[];
begin
  if has_function_privilege('anon','public.billing_provider_subscription_candidates(integer,boolean)','execute')
     or has_function_privilege('authenticated','public.billing_provider_subscription_candidates(integer,boolean)','execute')
     or not has_function_privilege('service_role','public.billing_provider_subscription_candidates(integer,boolean)','execute')
  then raise exception 'Unexpected scheduler queue grants'; end if;

  foreach fixture in array array['unbound-create','active-fixture','bound-mandate','financial-review',
    'archived-attempt','replacement','prior-payment'] || array(select 'closed-' || n from generate_series(1,30) n)
  loop
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(prefix || fixture,'Synthetic reconciliation queue verification','Fashion','English',fixture='active-fixture');
    insert into public.billing_subscriptions(
      id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,provider_status,attempt_no,
      amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
      trial_started_at,trial_ends_at,access_started_at,consent_version,review_required,last_checked_at
    ) values(
      gen_random_uuid(),prefix || fixture,prefix || fixture,'starter-test-v1',
      case when fixture='unbound-create' then 'plan_QueueTest' else 'synthetic-no-provider' end,
      case fixture when 'bound-mandate' then 'sub_QaQueueBound' || reference
        when 'prior-payment' then 'sub_QaQueuePaid' || reference end,
      case when fixture='unbound-create' then 'creating' else 'active' end,1,99900,'INR','["widget"]',30,30000,
      trial_end-interval '78 hours',trial_end,
      case when fixture='unbound-create' then null else trial_end-interval '72 hours' end,
      case when fixture='unbound-create' then 'trial-autopay-2026-11-21-full-72h' else 'synthetic-hosted-usage-v1' end,
      fixture='financial-review',case when fixture like 'closed-%' then null else now()-interval '2 years' end
    );
  end loop;

  select id into strict archived from public.billing_subscriptions where brand_id=prefix || 'archived-attempt';
  insert into public.billing_subscription_attempt_archive(subscription_id,attempt_no,provider_subscription_id,trial_ends_at,reason)
  values(archived,1,'sub_QaQueueArchived' || reference,trial_end,'insufficient_trial_time');
  select id into strict replaced from public.billing_subscriptions where brand_id=prefix || 'replacement';
  insert into public.billing_mandate_replacements(id,subscription_id,old_provider_subscription_id,provider_plan_id,
    plan_version,scheduled_start_at,consent_version)
  values(gen_random_uuid(),replaced,'sub_QaQueuePredecessor' || reference,'plan_QueueTest','starter-test-v1',
    now()+interval '4 days','renewal-autopay-2026-11-21-v1');
  select id into strict paid from public.billing_subscriptions where brand_id=prefix || 'prior-payment';
  perform public.apply_verified_subscription_payment(paid,'sub_QaQueuePaid' || reference,'pay_QaQueuePaid' || reference,
    'inv_QaQueuePaid' || reference,99900,'INR',trial_end,trial_end+interval '1 month',trial_end);
  update public.billing_subscriptions set provider_subscription_id=null where id=paid;

  set local role service_role;
  select array_agg(replace(candidate.brand_id,prefix,'') order by candidate.brand_id) into candidates
  from public.billing_provider_subscription_candidates(25,false) candidate
  where candidate.brand_id like prefix || '%';
  select array_agg(replace(candidate.brand_id,prefix,'') order by candidate.brand_id) into issue_candidates
  from public.billing_provider_subscription_candidates(201,true) candidate
  where candidate.brand_id like prefix || '%';
  reset role;
  if candidates is distinct from array['active-fixture','archived-attempt','bound-mandate','financial-review',
    'prior-payment','replacement','unbound-create']
  then raise exception 'Unexpected scheduler queue candidates %',candidates; end if;
  if candidates is distinct from issue_candidates
  then raise exception 'Unexpected billing monitor candidates %',issue_candidates; end if;
end $$;
