-- Run inside a rollback transaction. All billing references are synthetic.
do $$
<<fixture>>
declare
  checked_at constant timestamptz := date_trunc('second', now());
  scenario text;
  suffix text;
  brand text;
  owner_id text;
  subscription_id uuid;
  replacement_id uuid;
  provider text;
  successor text;
  payment text;
  failed_invoice text;
  paid_end timestamptz;
  paid_start timestamptz;
  first_failure timestamptz;
  grace_end timestamptz;
  preview jsonb;
  wallet_preview jsonb;
  expected_status text;
begin
  if has_function_privilege('anon','public.workspace_retention_preview(text,text)','execute')
    or has_function_privilege('authenticated','public.workspace_retention_preview(text,text)','execute')
    or not has_function_privilege('service_role','public.workspace_retention_preview(text,text)','execute')
    or has_function_privilege('service_role','public.billing_verified_grace_evidence(text,text)','execute')
  then raise exception 'Unexpected retention evidence grants'; end if;

  foreach scenario in array array[
    'current-grace','same-plan','late-only','interrupted','review-due',
    'downgrade','different-invoice','ambiguous-transition','renewed'
  ]
  loop
    subscription_id := gen_random_uuid();
    replacement_id := gen_random_uuid();
    suffix := replace(subscription_id::text, '-', '');
    brand := 'qa-grace-retention-' || suffix;
    owner_id := 'qa-owner-' || suffix;
    provider := 'sub_Retention' || suffix;
    successor := 'sub_RetentionSuccessor' || suffix;
    payment := 'pay_Retention' || suffix;
    failed_invoice := 'inv_RetentionFailed' || suffix;
    paid_end := checked_at - case scenario
      when 'current-grace' then interval '1 hour'
      when 'review-due' then interval '93 days'
      else interval '60 hours' end;
    paid_start := paid_end - interval '30 days';
    grace_end := paid_end + interval '48 hours';
    first_failure := case when scenario='late-only' then grace_end else paid_end + interval '1 minute' end;
    insert into public.brands(id,brand_name,brand_category,support_language,is_active)
      values(brand,'Synthetic retention verification','Fashion','English',false);
    insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
      provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
      trial_started_at,trial_ends_at,access_started_at,consent_version)
    values(subscription_id,brand,owner_id,'growth-test-v1','plan_Retention',provider,
      'active',319900,'INR','["widget","whatsapp","instagram"]',30,30000,paid_start-interval '78 hours',
      paid_start,paid_start-interval '72 hours','synthetic-retention-test');
    perform public.apply_subscription_payment_with_usage_cycle(subscription_id,provider,payment,
      'inv_Retention' || suffix,319900,'INR',paid_start,paid_end,paid_start);
    perform public.post_wallet_credit(gen_random_uuid(),brand,'synthetic-retention:' || suffix,1000);

    if scenario in ('downgrade','different-invoice') then
      update public.billing_subscriptions s set provider_status='completed' where s.id=subscription_id;
      insert into public.billing_mandate_replacements (
        id,subscription_id,old_provider_subscription_id,provider_subscription_id,provider_plan_id,plan_version,
        scheduled_start_at,provider_status,consent_version,created_at,downgrade_plan,downgrade_owner_user_id,
        downgrade_predecessor_payment_id,previous_plan_version,previous_provider_plan_id,previous_provider_start_at,previous_amount_paise
      ) values (replacement_id,subscription_id,provider,successor,'plan_RetentionTarget','starter-test-v1',
        paid_end,'authenticated','scheduled-downgrade-autopay-v1',paid_end-interval '7 days',
        '{"id":"starter-test-v1","amount_paise":99900,"currency":"INR","features":["widget"]}',
        owner_id,payment,'growth-test-v1','plan_Retention',paid_start,319900);
      if not public.observe_downgrade_provider_state(replacement_id,successor,'pending',first_failure,failed_invoice,false)
        or not public.observe_downgrade_provider_state(replacement_id,successor,'halted',checked_at-interval '1 second',
          case when scenario='different-invoice' then failed_invoice || 'Changed' else failed_invoice end,false)
      then raise exception 'Could not record matched downgrade evidence'; end if;
    else
      update public.billing_subscriptions s set provider_status='pending' where s.id=subscription_id;
      if public.workspace_retention_preview(brand,owner_id)->>'status' is distinct from 'needs_review'
      then raise exception 'No renewal evidence must remain under review'; end if;
      if not public.record_billing_renewal_observation(subscription_id,provider,paid_end,'pending',first_failure)
      then raise exception 'Could not record initial failure observation'; end if;
      if scenario='same-plan' then
        -- An existing verified row can predate the new continuity column.
        update public.billing_renewal_observations o set failure_observed_since=null
          where o.subscription_id=fixture.subscription_id and o.paid_until=paid_end;
      end if;
      if scenario='interrupted' then
        update public.billing_subscriptions s set provider_status='active' where s.id=subscription_id;
        if not public.record_billing_renewal_observation(subscription_id,provider,paid_end,'active',paid_end+interval '2 hours')
        then raise exception 'Could not record intervening recovery'; end if;
      end if;
      update public.billing_subscriptions s set provider_status='halted' where s.id=subscription_id;
      if not public.record_billing_renewal_observation(subscription_id,provider,paid_end,'halted',checked_at-interval '1 second')
        or public.record_billing_renewal_observation(subscription_id,provider,paid_end,'halted',first_failure)
      then raise exception 'Renewal observations are not ordered'; end if;
      if scenario='ambiguous-transition' then
        insert into public.billing_mandate_replacements (
          id,subscription_id,old_provider_subscription_id,provider_plan_id,plan_version,scheduled_start_at,consent_version
        ) values (replacement_id,subscription_id,provider,'plan_Retention','growth-test-v1',paid_end,'synthetic-retention-test');
      elsif scenario='renewed' then
        update public.billing_subscriptions s set provider_status='active' where s.id=subscription_id;
        perform public.apply_subscription_payment_with_usage_cycle(subscription_id,provider,'pay_RetainedAgain'||suffix,
          'inv_RetainedAgain'||suffix,319900,'INR',paid_end,paid_end+interval '30 days',checked_at);
      end if;
    end if;

    if scenario='current-grace' then
      insert into public.ai_spending_policies(brand_id,daily_cap_subpaise,cycle_cap_subpaise,business_timezone)
        values(brand,700,900,'Asia/Kolkata');
    end if;

    set local role service_role;
    preview := public.workspace_retention_preview(brand,owner_id);
    wallet_preview := public.read_wallet_summary_snapshot(brand,owner_id,false);
    if wallet_preview->'balance'->>'availableSubpaise' is distinct from '1000'
      or wallet_preview->>'mode' is distinct from
        (case scenario when 'current-grace' then 'grace' when 'renewed' then 'active' else 'inactive' end)
      or wallet_preview->'prepaidUsageEligible' is distinct from to_jsonb(scenario in ('current-grace','renewed'))
    then raise exception 'Wallet eligibility or preserved credit was incorrect for %: %', scenario, wallet_preview; end if;
    if scenario='current-grace' and (
      wallet_preview->'cycle' is distinct from 'null'::jsonb
      or (wallet_preview->>'graceEndsAt')::timestamptz is distinct from grace_end
      or wallet_preview->'spendingCapacity'->>'dailyRemainingSubpaise' is distinct from '700'
      or wallet_preview->'spendingCapacity'->>'cycleRemainingSubpaise' is distinct from '900'
    ) then raise exception 'Grace exposed expired included tokens or dropped the spending caps'; end if;
    if public.workspace_retention_preview(brand,owner_id || '-foreign') is not null
      or public.billing_grace_eligible(brand,'instagram') is distinct from (scenario='current-grace')
      or not exists (select 1 from public.ai_credit_accounts a where a.brand_id=brand and a.available_subpaise=1000
        and a.reserved_subpaise=0)
    then raise exception 'Tenant scope, current access or wallet invariant failed for %', scenario; end if;

    expected_status := case scenario when 'current-grace' then 'grace' when 'review-due' then 'review_due'
      when 'same-plan' then 'retained' when 'downgrade' then 'retained' when 'renewed' then null
      else 'needs_review' end;
    if preview->>'status' is distinct from expected_status
    then raise exception 'Unexpected retention state for %: %', scenario, preview; end if;
    if expected_status in ('retained','review_due') then
      if (preview->>'accessEndedAt')::timestamptz is distinct from grace_end
        or (preview->>'retainUntil')::timestamptz is distinct from grace_end + interval '2160 hours'
      then raise exception 'Retention date did not start at original grace cutoff for %', scenario; end if;
    elsif scenario='current-grace' then
      if (preview->>'graceEndsAt')::timestamptz is distinct from grace_end or preview ? 'retainUntil'
      then raise exception 'Active grace started retention prematurely'; end if;
    elsif preview ? 'retainUntil' or preview ? 'accessEndedAt' then
      raise exception 'Uncertain or renewed workspace received a retention date';
    end if;
    reset role;
  end loop;
end $$;
