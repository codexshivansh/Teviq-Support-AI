do $$
declare
  suffix constant text := replace(gen_random_uuid()::text,'-','');
  brand constant text := 'qa-groq-cost-' || suffix;
  provider constant text := 'sub_Cost' || suffix;
  subscription constant uuid := gen_random_uuid();
  requests constant uuid[] := array[gen_random_uuid(),gen_random_uuid(),gen_random_uuid()];
  channels constant text[] := array['widget','whatsapp','instagram'];
  started_at constant timestamptz := date_trunc('second',now()) - interval '20 days';
  paid_until constant timestamptz := started_at + interval '30 days';
  receipt public.ai_groq_request_receipts%rowtype;
  received_at timestamptz;
begin
  if has_function_privilege('anon','public.record_funded_groq_usage_with_cost_evidence(uuid,integer,integer,integer,text,text,integer,text,integer,boolean)','execute')
    or has_function_privilege('authenticated','public.record_funded_groq_usage_with_cost_evidence(uuid,integer,integer,integer,text,text,integer,text,integer,boolean)','execute')
    or has_table_privilege('service_role','public.ai_groq_request_receipts','update')
  then raise exception 'Groq cost evidence must use its protected application transaction'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values(brand,'Groq cost fixture','Fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    provider_subscription_id,provider_status,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
    trial_started_at,trial_ends_at,access_started_at,consent_version)
  values(subscription,brand,brand||'-owner','growth-test-v1','plan_Cost',provider,'active',319900,'INR',
    '["widget","whatsapp","instagram"]',30,30000,started_at-interval '78 hours',started_at,
    started_at-interval '72 hours','synthetic-cost-evidence');
  perform public.apply_subscription_payment_with_usage_cycle(subscription,provider,'pay_Cost'||suffix,'inv_Cost'||suffix,
    319900,'INR',started_at,paid_until,started_at);

  set local role service_role;
  for i in 1..3 loop
    if public.reserve_funded_ai_usage(requests[i],brand,channels[i],'requested-alias',300,2147483647,199000000)
      is distinct from 'allowed'
    then raise exception 'Unexpected reservation denial for %', channels[i]; end if;
  end loop;

  if public.settle_funded_groq_usage(requests[1],150,20,170,'req_CostA'||suffix,'chatcmpl-CostA'||suffix,200)
    is distinct from 'settled' then raise exception 'Old runtime could not settle after migration'; end if;
  select recorded_at into strict received_at from public.ai_groq_request_receipts where reservation_id=requests[1];
  select * into strict receipt from public.ai_groq_request_receipts where reservation_id=requests[1];
  if receipt.response_model is not null or receipt.cached_prompt_tokens is not null
    then raise exception 'Legacy receipt was backfilled without evidence'; end if;

  if public.record_funded_groq_usage_with_cost_evidence(requests[1],150,20,170,
    'req_CostA'||suffix,'chatcmpl-CostA'||suffix,200,'openai/gpt-oss-20b',null,false) is distinct from 'already_settled'
    or public.record_funded_groq_usage_with_cost_evidence(requests[1],150,20,170,
    'req_CostA'||suffix,'chatcmpl-CostA'||suffix,200,null,0,true) is distinct from 'already_settled'
  then raise exception 'Enrichment of the same receipt changed settlement'; end if;
  select * into strict receipt from public.ai_groq_request_receipts where reservation_id=requests[1];
  if receipt.response_model is distinct from 'openai/gpt-oss-20b' or receipt.cached_prompt_tokens is distinct from 0
     or receipt.recorded_at is distinct from received_at
    then raise exception 'Exact receipt enrichment lost the returned model, zero cache, or timestamp'; end if;

  if public.record_funded_groq_usage_with_cost_evidence(requests[2],150,20,170,
    'req_CostB'||suffix,'chatcmpl-CostB'||suffix,200,'openai/gpt-oss-20b',128,false) is distinct from 'settled'
    or public.record_funded_groq_usage_with_cost_evidence(requests[3],150,20,170,
    'req_CostC'||suffix,'chatcmpl-CostC'||suffix,200,'openai/gpt-oss-20b',null,true) is distinct from 'settlement_pending'
  then raise exception 'New runtime did not settle or schedule existing recovery'; end if;
  begin
    perform public.record_funded_groq_usage_with_cost_evidence(requests[3],150,20,170,
      'req_CostC'||suffix,'chatcmpl-CostC'||suffix,200,'different-model',null,false);
    raise exception 'Conflicting metadata unexpectedly settled';
  exception when raise_exception then
    if sqlerrm <> 'Conflicting Groq cost evidence' then raise; end if;
  end;
  if not exists (select from public.ai_groq_request_receipts where reservation_id=requests[3]
       and response_model='openai/gpt-oss-20b' and cached_prompt_tokens is null
       and next_settlement_attempt_at is not null)
  then raise exception 'Conflict overwrote evidence or cleared the recovery job'; end if;
  reset role;

  if (select sum(actual_tokens) from public.ai_wallet_reservations where id=any(requests)) is distinct from 340
    or not exists (select from public.ai_wallet_reservations where id=requests[3] and status='reserved')
    or exists (select from public.ai_credit_ledger where reservation_id=any(requests))
  then raise exception 'Groq metadata changed token, reservation or wallet accounting'; end if;
end $$;
