do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-first-charge-'||tag;
  due timestamptz := date_trunc('second',now())-interval '2 hours';
  trial_started timestamptz := due-interval '78 hours';
  authorized_at timestamptz := trial_started+interval '3 hours';
  next_boundary timestamptz := due+interval '1 month';
  fixture_subscription uuid := gen_random_uuid();
  provider text := 'sub_QaFirstCharge'||tag;
  payment text := 'pay_QaFirstCharge'||tag;
  invoice text := 'inv_QaFirstCharge'||tag;
  reported_at timestamptz;
  trial_cycle uuid;
  paid_cycle uuid;
  result text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Scheduled trial debit QA','fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
    consent_version,trial_started_at,trial_ends_at,access_started_at,provider_start_at,provider_status)
    values(fixture_subscription,brand,'user_QaFirstCharge'||tag,'starter-test-v1','plan_QaFirstCharge',provider,99900,'INR',
      '["widget"]',30,30000,'trial-autopay-2026-11-21-full-72h',trial_started,due,authorized_at,due,'active');

  set local role service_role;
  trial_cycle := public.record_subscription_usage_cycle(fixture_subscription);
  foreach reported_at in array array[due-interval '1 second',null::timestamptz] loop
    begin
      perform public.apply_subscription_payment_with_usage_cycle(
        fixture_subscription,provider,payment,invoice,99900,'INR',due,next_boundary,reported_at
      );
      raise exception 'Unverified capture time was applied';
    exception when raise_exception then
      if sqlerrm <> 'scheduled_first_charge_time_requires_review' then raise; end if;
    end;
  end loop;
  begin
    perform public.apply_subscription_payment_with_usage_cycle(
      fixture_subscription,provider,payment,invoice,99900,'INR',due,next_boundary,now()+interval '1 minute'
    );
    raise exception 'A future capture time was applied';
  exception when raise_exception then
    if sqlerrm <> 'Invalid invoice' then raise; end if;
  end;
  reset role;

  if exists(select 1 from public.billing_subscription_payments where subscription_id=fixture_subscription)
    or exists(select 1 from public.ai_usage_cycles where subscription_id=fixture_subscription and cycle_kind='paid')
    or exists(select 1 from public.billing_subscriptions s where s.id=fixture_subscription and s.paid_until is not null)
    or not exists(select 1 from public.ai_usage_cycles c where c.id=trial_cycle and cycle_kind='trial'
      and period_start=authorized_at and period_end=authorized_at+interval '72 hours')
  then raise exception 'Rejected first debit changed paid access or the original trial cycle'; end if;

  set local role service_role;
  result := public.apply_subscription_payment_with_usage_cycle(fixture_subscription,provider,payment,invoice,99900,'INR',due,next_boundary,due);
  if result <> 'paid' then raise exception 'First debit at the agreed time did not post'; end if;
  result := public.apply_subscription_payment_with_usage_cycle(fixture_subscription,provider,payment,invoice,99900,'INR',due,next_boundary,null);
  if result <> 'already_applied' then raise exception 'Historical payment replay was broken'; end if;
  paid_cycle := public.record_subscription_usage_cycle(fixture_subscription,payment);
  reset role;

  if (select count(*) from public.billing_subscription_payments where subscription_id=fixture_subscription)<>1
    or (select count(*) from public.ai_usage_cycles where subscription_id=fixture_subscription and cycle_kind='paid')<>1
    or not exists(select 1 from public.billing_subscription_payments where subscription_id=fixture_subscription
      and payment_id=payment and invoice_id=invoice and provider_paid_at=due and amount_paise=99900)
    or not exists(select 1 from public.ai_usage_cycles c where c.id=paid_cycle and period_start=due
      and period_end=next_boundary and included_allowance=1000000 and source_payment_id=payment)
    or (select s.paid_until from public.billing_subscriptions s where s.id=fixture_subscription) is distinct from next_boundary
    or has_function_privilege('authenticated','public.guard_scheduled_first_subscription_charge_time()','execute')
  then raise exception 'Wrong captured-payment ledger, funded cycle or trigger grants'; end if;
end $$;
