create function pg_temp.make_settlement_report_row(
  kind text, event_id text, gross bigint, credit bigint, debit bigint,
  currency text default 'INR', payment text default null, ordered text default null,
  fee bigint default 0, tax bigint default 0, held boolean default false
) returns jsonb language sql as $$
  select jsonb_build_object('entryType',kind,'entityId',event_id,'currency',currency,
    'amountMinor',gross::text,'creditMinor',credit::text,'debitMinor',debit::text,'feeMinor',fee::text,'taxMinor',tax::text,
    'onHold',held,'settled',true,'createdAt',1738380000,'settledAt',1738390000,
    'settlementId','setl_TestFinanceFixture','paymentId',payment,'orderId',ordered)
$$;

do $$
declare
  tag constant text := replace(gen_random_uuid()::text,'-','');
  source constant text := tag || tag;
  other_source constant text := tag || reverse(tag);
  hold_source constant text := reverse(tag) || tag;
  brand constant text := 'qa-settlement-' || tag;
  subscription constant uuid := gen_random_uuid();
  recharge constant uuid := gen_random_uuid();
  start_at constant timestamptz := date_trunc('second',now())-interval '10 days';
  day constant date := (now() at time zone 'Asia/Kolkata')::date-1;
  entries jsonb;
  extended jsonb;
  result jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values(brand,'Settlement QA','fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,trial_started_at,trial_ends_at,
    access_started_at,consent_version)
  values(subscription,brand,brand||'-owner','starter-test-v1','plan_QA','sub_'||tag,
    'active',99900,'INR','["widget"]',30,30000,start_at-interval '78 hours',start_at,
    start_at-interval '72 hours','synthetic-settlement');
  perform public.apply_subscription_payment_with_usage_cycle(subscription,'sub_'||tag,'pay_Capture'||tag,
    'inv_Capture'||tag,99900,'INR',start_at,start_at+interval '30 days',start_at);
  insert into public.billing_subscription_refund_events(provider_refund_id,payment_id,amount_paise,currency)
  values('rfnd_Recurring'||tag,'pay_Capture'||tag,10000,'INR'),('rfnd_WrongParent'||tag,'pay_Capture'||tag,500,'INR');
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,currency,
    provider_order_id,provider_payment_id,status,paid_at)
  values(recharge,brand,brand||'-owner',10000,1800,11800,'INR','order_Wallet'||tag,'pay_Wallet'||tag,'paid',now());

  entries := jsonb_build_array(
    pg_temp.make_settlement_report_row('payment','pay_Capture'||tag,99900,99701,0,'INR',null,null,199,28),
    pg_temp.make_settlement_report_row('refund','rfnd_Recurring'||tag,10000,0,10000,'INR','pay_Capture'||tag),
    pg_temp.make_settlement_report_row('payment','pay_Wallet'||tag,11800,11564,0,'INR',null,'order_Wallet'||tag,236,36),
    pg_temp.make_settlement_report_row('payment','pay_Unknown'||tag,123,123,0),
    pg_temp.make_settlement_report_row('payment','pay_Held'||tag,500,500,0,'INR',null,null,0,0,true),
    pg_temp.make_settlement_report_row('refund','rfnd_WrongParent'||tag,500,0,500,'INR','pay_Wallet'||tag),
    pg_temp.make_settlement_report_row('refund','rfnd_Recurring'||tag||'USD',11,0,11,'USD','pay_Capture'||tag),
    pg_temp.make_settlement_report_row('adjustment','adj_USD'||tag,11,11,0,'USD')
  );
  set local role service_role;
  result := public.reconcile_razorpay_test_settlement_report(source,day,entries,false);
  if result is distinct from jsonb_build_object('mode','test','reportDay',day::text,
    'rows',8,'reportNeedsReview',false,'recordedRevision',null,'currencies',jsonb_build_array(
      jsonb_build_object('currency','INR','matched',3,'unallocated',1,'pending',1,'needsReview',1,
        'creditMinor','111265','debitMinor','10000','feeMinor','435','taxMinor','64',
        'unallocatedCreditMinor','623','unallocatedDebitMinor','500'),
      jsonb_build_object('currency','USD','matched',0,'unallocated',2,'pending',0,'needsReview',0,
        'creditMinor','0','debitMinor','0','feeMinor','0','taxMinor','0',
        'unallocatedCreditMinor','11','unallocatedDebitMinor','11')
    ))
  then raise exception 'Unexpected settlement attribution: %',result; end if;

  result := public.reconcile_razorpay_test_settlement_report(source,day,entries,true);
  if result->>'recordedRevision' is distinct from '1' then raise exception 'First import not recorded'; end if;
  result := public.reconcile_razorpay_test_settlement_report(source,day,
    (select jsonb_agg(entry order by position desc) from jsonb_array_elements(entries) with ordinality as r(entry,position)),true);
  if result->>'recordedRevision' is distinct from '1' or result->>'reportNeedsReview' is distinct from 'false'
    then raise exception 'Reordered evidence was not an exact replay'; end if;

  extended := entries || jsonb_build_array(pg_temp.make_settlement_report_row('adjustment','adj_Late'||tag,90,0,90));
  result := public.reconcile_razorpay_test_settlement_report(source,day,extended,true);
  if result->>'recordedRevision' is distinct from '2' or result->>'reportNeedsReview' is distinct from 'false'
     or result->'currencies'->0->>'unallocatedDebitMinor' is distinct from '590'
  then raise exception 'Monotonic late rows were not observed distinctly'; end if;

  result := public.reconcile_razorpay_test_settlement_report(source,day-1,jsonb_build_array(entries->0),true);
  if result->>'reportNeedsReview' is distinct from 'true' or result->'currencies'->0->'creditMinor' is distinct from 'null'::jsonb
  then raise exception 'Same settlement across report days escaped review'; end if;

  result := public.reconcile_razorpay_test_settlement_report(source,day,entries,true);
  if result->>'recordedRevision' is distinct from '3' or result->>'reportNeedsReview' is distinct from 'true'
    or result->'currencies'->0->'creditMinor' is distinct from 'null'::jsonb
  then raise exception 'Removed or cross-day evidence did not invalidate report totals'; end if;

  result := public.reconcile_razorpay_test_settlement_report(other_source,day,entries,true);
  if result->>'recordedRevision' is distinct from '1' or result->>'reportNeedsReview' is distinct from 'false'
  then raise exception 'Different credential evidence was merged'; end if;

  result := public.reconcile_razorpay_test_settlement_report(hold_source,day,
    jsonb_build_array((entries->0)||jsonb_build_object('settled',false,'settledAt',null,'settlementId',null)),true);
  if result->'currencies'->0->>'pending' is distinct from '1' then raise exception 'Pending line not retained'; end if;
  result := public.reconcile_razorpay_test_settlement_report(hold_source,day,jsonb_build_array(entries->0),true);
  if result->>'recordedRevision' is distinct from '2' or result->>'reportNeedsReview' is distinct from 'false'
    or result->'currencies'->0->>'creditMinor' is distinct from '99701'
  then raise exception 'A valid settlement finalization did not refine pending evidence'; end if;

  begin
    perform public.reconcile_razorpay_test_settlement_report(source,day,jsonb_build_array(entries->0,entries->0),true);
    raise exception 'Duplicate evidence accepted';
  exception when raise_exception then
    if sqlerrm<>'duplicate_settlement_recon_entry' then raise; end if;
  end;
  begin
    perform public.reconcile_razorpay_test_settlement_report(source,day,
      jsonb_build_array((entries->0)||jsonb_build_object('notes','must not be stored')),true);
    raise exception 'Unexpected customer data accepted';
  exception when raise_exception then
    if sqlerrm<>'invalid_settlement_recon_entry' then raise; end if;
  end;

  reset role;
  if (select count(*) from public.razorpay_test_settlement_reports where source_key_fingerprint=source)<>4
    or (select count(*) from public.razorpay_test_settlement_reports where source_key_fingerprint=other_source)<>1
    or (select count(*) from public.razorpay_test_settlement_reports where source_key_fingerprint=hold_source)<>2
    or exists (select from public.ai_credit_ledger where brand_id=brand)
    or (select count(*) from public.billing_subscription_payments where subscription_id=subscription)<>1
    or has_function_privilege('authenticated','public.reconcile_razorpay_test_settlement_report(text,date,jsonb,boolean)','execute')
    or has_function_privilege('service_role','public.match_razorpay_test_settlement_entries(jsonb)','execute')
    or has_table_privilege('service_role','public.razorpay_test_settlement_reports','select')
  then raise exception 'Settlement report escaped evidence-only storage or privilege boundary'; end if;
end $$;
