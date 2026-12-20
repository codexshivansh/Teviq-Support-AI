do $test$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-credit-spending-'||tag;
  owner_id text := 'user_Spending'||tag;
  foreign_brand text := brand||'-foreign';
  foreign_owner_id text := owner_id||'Foreign';
  subscription_id uuid := gen_random_uuid();
  cycle uuid;
  auto_id uuid := gen_random_uuid();
  consent uuid := gen_random_uuid();
  current_recharge uuid := gen_random_uuid();
  old_recharge uuid := gen_random_uuid();
  uncredited uuid := gen_random_uuid();
  grace_recharge uuid := gen_random_uuid();
  sample record;
  cycle_start timestamptz := date_trunc('second',now())-interval '2 days';
  cycle_end timestamptz := cycle_start+interval '1 month';
  grace_start timestamptz := date_trunc('second',now())-interval '15 minutes';
  payment text := 'pay_Cycle'||tag;
  previous_payment text := 'pay_Previous'||tag;
  provider text := 'sub_Spending'||tag;
  report jsonb;
  first_page jsonb;
  second_page jsonb;
begin
  if has_function_privilege('anon','public.read_customer_credit_spending(text,text)','execute')
    or has_function_privilege('authenticated','public.read_customer_credit_spending(text,text)','execute') then
    raise exception 'Credit spending RPC must be service-only';
  end if;
  insert into public.brands(id,brand_name,brand_category,support_language,is_active) values
    (brand,'Credit spending QA','fashion','en',true),(foreign_brand,'Other workspace QA','fashion','en',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values
    (owner_id,brand,owner_id),(foreign_owner_id,foreign_brand,foreign_owner_id);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
    values(brand,owner_id||'Admin','admin','active');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
    access_started_at,provider_start_at,provider_status)
    values(subscription_id,brand,owner_id,'credit-subscription-inr-v1','plan_QaSpending',provider,99900,'INR',
      '["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',
      cycle_start-interval '1 month 78 hours',cycle_start-interval '1 month',cycle_start-interval '1 month 75 hours',
      cycle_start-interval '1 month','active');

  set local role service_role;
  if public.read_customer_credit_spending(brand,owner_id) is distinct from '{"period":null}'::jsonb then
    raise exception 'A subscription without a verified paid cycle must have no spending window';
  end if;
  if public.apply_subscription_payment_with_usage_cycle(subscription_id,provider,previous_payment,'inv_Previous'||tag,
    99900,'INR',cycle_start-interval '1 month',cycle_start,cycle_start-interval '1 month') is distinct from 'paid'
    or public.apply_subscription_payment_with_usage_cycle(subscription_id,provider,payment,'inv_Cycle'||tag,
      99900,'INR',cycle_start,cycle_end,cycle_start) is distinct from 'paid' then
    raise exception 'Could not provision verified cycle payment fixtures';
  end if;
  reset role;
  select id into strict cycle from public.ai_usage_cycles where source_payment_id=payment;

  for sample in select * from (values
    (current_recharge,'Manual',1800,'paid',cycle_start),
    (old_recharge,'OldManual',100,'paid',cycle_start-interval '1 microsecond'),
    (gen_random_uuid(),'EndBoundary',200,'paid',cycle_end),
    (uncredited,'Uncredited',500,'refunded',cycle_start+interval '1 hour'),
    (gen_random_uuid(),'Pending',300,'order_created',null)
  ) as recharge(id,suffix,tax,final_status,recorded_at)
  loop
    insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
      credit_units,credit_price_version,credit_tax_bps)
      values(sample.id,brand,owner_id,10000,sample.tax,10000+sample.tax,500000,'credit-recharge-inr-test-v1',sample.tax);
    if sample.final_status='paid' then
      insert into public.ai_credit_unit_ledger(recharge_id,kind,units) values(sample.id,'manual_purchase',500000);
    end if;
    update public.ai_wallet_recharges set status=sample.final_status,provider_order_id='order_'||sample.suffix||tag,
      provider_payment_id=case when sample.final_status<>'order_created' then 'pay_'||sample.suffix||tag end,
      paid_at=case when sample.final_status='paid' then sample.recorded_at end,
      uncredited_refunded_at=case when sample.final_status='refunded' then sample.recorded_at end
      where id=sample.id;
  end loop;
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,status,
    provider_payment_id,paid_at)
    values(gen_random_uuid(),foreign_brand,foreign_owner_id,10000,400,10400,'paid','pay_Foreign'||tag,cycle_start);
  insert into public.ai_wallet_refund_events(provider_refund_id,recharge_id,provider_payment_id,amount_paise,currency,recorded_at)
    values('rfnd_CurrentOne'||tag,current_recharge,'pay_Manual'||tag,500,'INR',cycle_start),
      ('rfnd_CurrentTwo'||tag,current_recharge,'pay_Manual'||tag,200,'INR',cycle_start+interval '1 second'),
      ('rfnd_OldManual'||tag,old_recharge,'pay_OldManual'||tag,120,'INR',cycle_start),
      ('rfnd_Uncredited'||tag,uncredited,'pay_Uncredited'||tag,10500,'INR',cycle_start+interval '1 hour'),
      ('rfnd_Future'||tag,current_recharge,'pay_Manual'||tag,400,'INR',now()+interval '1 minute');
  insert into public.billing_subscription_refund_events(provider_refund_id,payment_id,amount_paise,currency,recorded_at)
    values('rfnd_OldSubscription'||tag,previous_payment,2000,'INR',cycle_start),
      ('rfnd_BeforeCycle'||tag,previous_payment,1060,'INR',cycle_start-interval '1 microsecond');

  -- Synthetic historical capture evidence only. No consent or debit API is called.
  insert into public.ai_wallet_auto_topup_consents(id,subscription_id,brand_id,owner_user_id,currency,
    threshold_paise,net_paise,tax_policy_version,tax_basis_points,cycle_cap_paise,consent_version,disabled_at,disabled_by)
    values(consent,subscription_id,brand,owner_id,'INR',5000,10000,'qa-tax-v1',1800,50000,'wallet-auto-topup-v1',
      cycle_start+interval '1 hour',owner_id);
  insert into public.ai_wallet_auto_topup_reservations(id,brand_id,consent_id,cycle_id,currency,net_paise,tax_paise,
    reserved_at,provider_order_id,provider_order_bound_at,dispatch_claimed_at,provider_payment_id,completed_at)
    values(auto_id,brand,consent,cycle,'INR',10000,1800,cycle_start,'order_Auto'||tag,cycle_start,
      cycle_start,'pay_Auto'||tag,cycle_start+interval '1 hour');
  insert into public.ai_wallet_auto_topup_adjustments(provider_id,reservation_id,provider_payment_id,currency,kind,amount_paise,recorded_at)
    values('rfnd_Auto'||tag,auto_id,'pay_Auto'||tag,'INR','refund',250,cycle_start+interval '2 hours'),
      ('disp_Auto'||tag,auto_id,'pay_Auto'||tag,'INR','dispute',900,cycle_start+interval '2 hours');

  set local role service_role;
  report := public.read_customer_credit_spending(brand,owner_id)->'period';
  if report->>'mode' is distinct from 'paid' or report->>'currency' is distinct from 'INR'
    or (report->>'startsAt')::timestamptz is distinct from cycle_start
    or (report->>'endsAt')::timestamptz is distinct from cycle_end
    or report->'payments' is distinct from '{"total":"123500","subscription":"99900","manualRecharge":"11800","autoRecharge":"11800"}'::jsonb
    or report->'refunds' is distinct from '{"total":"13570","subscription":"2000","manualRecharge":"11320","uncreditedRecharge":"10500","autoRecharge":"250"}'::jsonb
    or position('pay_' in report::text)>0
    or public.read_customer_credit_spending(brand,foreign_owner_id) is not null
    or public.read_customer_credit_spending(brand,owner_id||'Admin') is not null then
    raise exception 'Paid credit spending does not reconcile to verified, owner-scoped records: %',report;
  end if;
  reset role;

  if has_function_privilege('anon','public.read_customer_credit_billing_history(text,text,timestamptz,text)','execute')
    or has_function_privilege('authenticated','public.read_customer_credit_billing_history(text,text,timestamptz,text)','execute') then
    raise exception 'Credit history RPC must be service-only';
  end if;
  set local role service_role;
  report := public.read_customer_credit_billing_history(brand,owner_id,null,null)->'entries';
  if jsonb_array_length(report)<>13
    or not report @> jsonb_build_array(jsonb_build_object('kind','subscription','status','paid',
      'invoiceId','inv_Cycle'||tag,'amountMinor','99900'))
    or not report @> '[{"kind":"manual_recharge","status":"paid","credits":"500","amountMinor":"11800","taxMinor":"1800"},
      {"kind":"manual_recharge","status":"pending","amountMinor":"10300"},{"kind":"auto_recharge","status":"paid","amountMinor":"11800"},
      {"kind":"uncredited_recharge_refund","status":"refunded","amountMinor":"10500"},
      {"kind":"auto_recharge_refund","status":"refunded","amountMinor":"250"}]'::jsonb
    or public.read_customer_credit_billing_history(brand,foreign_owner_id,null,null) is not null
    or public.read_customer_credit_billing_history(brand,owner_id||'Admin',null,null) is not null then
    raise exception 'Owner billing history omitted, duplicated or misclassified scoped records: %',report;
  end if;
  reset role;

  insert into public.ai_wallet_refund_events(provider_refund_id,recharge_id,provider_payment_id,amount_paise,currency,recorded_at)
    select 'rfnd_Page'||n||tag,current_recharge,'pay_Manual'||tag,1,'INR',cycle_start+interval '2.000001 hours'
    from generate_series(1,26) n;
  set local role service_role;
  first_page := public.read_customer_credit_billing_history(brand,owner_id,null,null)->'entries';
  second_page := public.read_customer_credit_billing_history(brand,owner_id,
    (first_page->24->>'occurredAt')::timestamptz,first_page->24->>'id')->'entries';
  if jsonb_array_length(first_page)<>26 or jsonb_array_length(second_page)<>14
    or first_page->25->>'id' is distinct from second_page->0->>'id'
    or exists (select from jsonb_array_elements(first_page-25) a
      join jsonb_array_elements(second_page) b on a->>'id'=b->>'id') then
    raise exception 'Credit billing history pagination lost rows at a same-timestamp boundary';
  end if;
  reset role;

  update public.billing_subscriptions set paid_until=grace_start,provider_status='pending' where id=subscription_id;
  update public.ai_usage_cycles set period_end=grace_start where id=cycle;
  update public.billing_subscription_payments set period_end=grace_start where payment_id=payment;
  if public.read_customer_credit_spending(brand,owner_id) is distinct from '{"period":null}'::jsonb then
    raise exception 'A provider status alone must not create a grace spending window';
  end if;
  if public.record_billing_renewal_observation(subscription_id,provider,grace_start,'pending',grace_start+interval '1 second')
    is distinct from true then
    raise exception 'Could not record verified renewal failure';
  end if;
  update public.ai_wallet_recharges set status='review' where provider_order_id='order_Pending'||tag;
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,
    credit_units,credit_price_version,credit_tax_bps)
    values(grace_recharge,brand,owner_id,11111,0,11111,500000,'credit-recharge-inr-test-v1',0);
  insert into public.ai_credit_unit_ledger(recharge_id,kind,units) values(grace_recharge,'manual_purchase',500000);
  update public.ai_wallet_recharges set status='paid',provider_order_id='order_Grace'||tag,
    provider_payment_id='pay_Grace'||tag,paid_at=grace_start where id=grace_recharge;
  report := public.read_customer_credit_spending(brand,owner_id)->'period';
  if report->>'mode' is distinct from 'grace' or (report->>'startsAt')::timestamptz is distinct from grace_start
    or (report->>'endsAt')::timestamptz is distinct from grace_start+interval '48 hours'
    or report->'payments'->>'total' is distinct from '11111' or report->'refunds'->>'total' is distinct from '0' then
    raise exception 'Grace window attributed earlier paid-cycle activity: %',report;
  end if;
end;
$test$;
