create function pg_temp.scoped_test_settlement(
  entry_type text, entity_id text, amount bigint, credit bigint, debit bigint,
  fee bigint default 0, tax bigint default 0, parent text default null
) returns jsonb language sql as $$
  select jsonb_build_object('entryType',entry_type,'entityId',entity_id,'currency','INR',
    'amountMinor',amount::text,'creditMinor',credit::text,'debitMinor',debit::text,'feeMinor',fee::text,
    'taxMinor',tax::text,'onHold',false,'settled',true,'createdAt',1738380000,'settledAt',1738390000,
    'settlementId','setl_ScopedFixture','paymentId',parent,'orderId',null);
$$;

do $$
declare
  tag constant text := replace(gen_random_uuid()::text,'-','');
  source constant text := tag || tag;
  second_source constant text := tag || reverse(tag);
  owner_id constant text := 'qa-settlement-owner-'||tag;
  cofounder_id constant text := 'qa-settlement-cofounder-'||tag;
  support_id constant text := 'qa-settlement-support-'||tag;
  primary_brand constant text := 'qa-settlement-first-'||tag;
  restricted_brand constant text := 'qa-settlement-restricted-'||tag;
  foreign_brand constant text := 'qa-settlement-foreign-'||tag;
  moment constant timestamptz := date_trunc('second',clock_timestamp());
  report_day constant date := (moment at time zone 'Asia/Kolkata')::date-1;
  primary_grant constant uuid := gen_random_uuid();
  wallet_recharge constant uuid := gen_random_uuid();
  board jsonb;
  subscription_total jsonb;
  wallet_total jsonb;
  duplicate_entry jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  select brand,'Scoped settlement QA','fashion','English',true
  from unnest(array[primary_brand,restricted_brand,foreign_brand]) brand;

  -- Each activated checkout is an independent known payment in the local ledger.
  insert into public.billing_orders(id,brand_id,owner_user_id,provider_order_id,provider_payment_id,plan_version,
    amount_paise,currency,duration_days,max_calls_per_day,max_tokens_per_day,features,status,activated_at)
  select gen_random_uuid(),brand,brand||'-owner','order_'||identity||tag,'pay_'||identity||tag,'starter-test-v1',
    99900,'INR',30,30,30000,'["widget"]','activated',moment-interval '32 days'
  from (values ('First',primary_brand),('Restricted',restricted_brand),('Outside',foreign_brand),
    ('WindowStart',primary_brand),('BeforeWindow',primary_brand),('Review',primary_brand),('Duplicate',primary_brand)) rows(identity,brand);

  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,currency,
    provider_order_id,provider_payment_id,status,paid_at)
  values(wallet_recharge,primary_brand,primary_brand||'-owner',10000,1800,11800,'INR',
    'order_Wallet'||tag,'pay_Wallet'||tag,'paid',moment);
  insert into public.ai_wallet_refund_events(provider_refund_id,recharge_id,provider_payment_id,amount_paise,currency)
  values('rfnd_Wallet'||tag,wallet_recharge,'pay_Wallet'||tag,1000,'INR');
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',moment),
    (cofounder_id,'cofounder_admin','active','fixture','fixture',moment),
    (support_id,'support_staff','active','fixture','fixture',moment);
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (gen_random_uuid(),owner_id,primary_brand,owner_id,'fixture',moment,moment+interval '1 hour'),
    (gen_random_uuid(),owner_id,restricted_brand,owner_id,'fixture',moment,moment+interval '1 hour'),
    (primary_grant,cofounder_id,primary_brand,owner_id,'fixture',moment,moment+interval '1 hour'),
    (gen_random_uuid(),cofounder_id,primary_brand,owner_id,'overlap',moment,moment+interval '30 minutes'),
    (gen_random_uuid(),cofounder_id,restricted_brand,owner_id,'restricted',moment,moment+interval '1 hour'),
    (gen_random_uuid(),support_id,primary_brand,owner_id,'fixture',moment,moment+interval '1 hour');
  insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
  values (cofounder_id,restricted_brand,'subscription_finance');

  set local role service_role;
  perform public.reconcile_razorpay_test_settlement_report(source,report_day,jsonb_build_array(
    pg_temp.scoped_test_settlement('payment','pay_First'||tag,99900,97900,0,2000,300),
    pg_temp.scoped_test_settlement('payment','pay_Restricted'||tag,99900,97000,0,2900,420),
    pg_temp.scoped_test_settlement('payment','pay_Outside'||tag,99900,98900,0,1000,125),
    pg_temp.scoped_test_settlement('payment','pay_Wallet'||tag,11800,11564,0,236,36),
    pg_temp.scoped_test_settlement('refund','rfnd_Wallet'||tag,1000,0,1000,0,0,'pay_Wallet'||tag),
    pg_temp.scoped_test_settlement('adjustment','adj_Nonallocated'||tag,5000,5000,0)
  ),true);
  perform public.reconcile_razorpay_test_settlement_report(source,report_day-29,jsonb_build_array(
    pg_temp.scoped_test_settlement('payment','pay_WindowStart'||tag,99900,97500,0,2400,240)),true);
  perform public.reconcile_razorpay_test_settlement_report(source,report_day-30,jsonb_build_array(
    pg_temp.scoped_test_settlement('payment','pay_BeforeWindow'||tag,99900,99900,0)),true);
  perform public.reconcile_razorpay_test_settlement_report(source,report_day-1,jsonb_build_array(
    pg_temp.scoped_test_settlement('payment','pay_Review'||tag,99900,99900,0)),true);
  perform public.reconcile_razorpay_test_settlement_report(source,report_day-1,'[]'::jsonb,true);
  duplicate_entry := jsonb_build_array(pg_temp.scoped_test_settlement('payment','pay_Duplicate'||tag,99900,99900,0));
  perform public.reconcile_razorpay_test_settlement_report(source,report_day-2,duplicate_entry,true);
  perform public.reconcile_razorpay_test_settlement_report(second_source,report_day-2,duplicate_entry,true);

  board := public.read_platform_subscription_portfolio(owner_id)->'razorpaySettlement';
  subscription_total := jsonb_build_object('currency','INR','matchedEntries',3,
    'creditMinor','292400','debitMinor','0','feeMinor','7300','taxMinor','960');
  wallet_total := jsonb_build_object('currency','INR','matchedEntries',2,
    'creditMinor','11564','debitMinor','1000','feeMinor','236','taxMinor','36');
  if board is distinct from jsonb_build_object('mode','test','from',(report_day-29)::text,'through',report_day::text,
    'subscriptions',jsonb_build_array(subscription_total),'prepaidWallet',jsonb_build_array(wallet_total))
  then raise exception 'Portfolio lost its settlement date, attribution or reviewer fence: %',board; end if;

  board := public.read_platform_subscription_portfolio(cofounder_id)->'razorpaySettlement';
  subscription_total := jsonb_build_object('currency','INR','matchedEntries',2,
    'creditMinor','195400','debitMinor','0','feeMinor','4400','taxMinor','540');
  if board->'subscriptions' is distinct from jsonb_build_array(subscription_total)
    or board->'prepaidWallet' is distinct from '[]'::jsonb
    or public.read_platform_subscription_portfolio(support_id) is not null
  then raise exception 'Portfolio exposed restricted settlement entries: %',board; end if;
  reset role;

  if not exists (select from public.platform_team_subscription_portfolio_audit
    where actor_user_id=cofounder_id and scope_ids=array[primary_grant])
    or has_function_privilege('service_role','public.read_scoped_razorpay_test_settlements(text[],timestamptz,boolean)','execute')
    or has_table_privilege('service_role','public.razorpay_test_settlement_local_entries','select')
  then raise exception 'Scoped settlement audit or database permissions failed'; end if;

  update public.platform_team_workspace_scopes set revoked_at=clock_timestamp()
    where user_id=cofounder_id and brand_id=primary_brand;
  set local role service_role;
  board := public.read_platform_subscription_portfolio(cofounder_id)->'razorpaySettlement';
  if board->'subscriptions' is distinct from '[]'::jsonb or board->'prepaidWallet' is distinct from '[]'::jsonb
  then raise exception 'Revoked scoped report still exposed settlement evidence'; end if;
  reset role;
end $$;
