do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  prefix text := 'qa-groq-list-' || suffix;
  owner_id text := prefix || '-owner';
  staff_id text := prefix || '-cofounder';
  moment timestamptz := date_trunc('second', clock_timestamp());
  primary_scope uuid := gen_random_uuid();
  primary_cycle uuid := gen_random_uuid();
  second_cycle uuid := gen_random_uuid();
  foreign_cycle uuid := gen_random_uuid();
  summary jsonb;
begin
  insert into public.groq_list_rate_versions
  values (prefix,moment-interval '1 hour',moment+interval '1 day',
      170000,90000,360000,'https://console.groq.com/docs/model/openai/gpt-oss-20b'),
    (prefix,moment-interval '3 days',moment-interval '2 days',
      170000,90000,360000,'https://console.groq.com/docs/model/openai/gpt-oss-20b');
  begin
    insert into public.groq_list_rate_versions
    values (prefix,moment,moment+interval '2 days',170000,90000,360000,
      'https://console.groq.com/docs/model/openai/gpt-oss-20b');
    raise exception 'Overlapping rate accepted';
  exception when exclusion_violation then
    null;
  end;

  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',moment),
    (staff_id,'cofounder_admin','active','fixture','fixture',moment);
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (prefix,'First Cost QA','fashion','English',true),
    (prefix||'-second','Second Cost QA','fashion','English',true),
    (prefix||'-foreign','Foreign Cost QA','fashion','English',true);
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (gen_random_uuid(),owner_id,prefix,owner_id,'fixture',moment,moment+interval '1 hour'),
    (gen_random_uuid(),owner_id,prefix||'-second',owner_id,'fixture',moment,moment+interval '1 hour'),
    (primary_scope,staff_id,prefix,owner_id,'fixture',moment,moment+interval '1 hour'),
    (gen_random_uuid(),staff_id,prefix,owner_id,'overlap',moment,moment+interval '30 minutes'),
    (gen_random_uuid(),staff_id,prefix||'-second',owner_id,'restricted',moment,moment+interval '1 hour');
  insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
  values (staff_id,prefix||'-second','subscription_finance');
  insert into public.ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
  values (primary_cycle,prefix,moment-interval '35 days',moment+interval '5 days',10000),
    (second_cycle,prefix||'-second',moment-interval '35 days',moment+interval '5 days',10000),
    (foreign_cycle,prefix||'-foreign',moment-interval '35 days',moment+interval '5 days',10000);

  with seeded as (
    insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,
      credit_reserved_subpaise,rate_subpaise_per_million,status,actual_tokens,created_at)
    select md5(prefix||n)::uuid,
      case n when 5 then prefix||'-second' when 11 then prefix||'-foreign' else prefix end,
      case n when 5 then second_cycle when 11 then foreign_cycle else primary_cycle end,
      (array['widget','whatsapp','instagram'])[1+(n % 3)],'requested-model',200,200,0,199000000,
      case n when 6 then 'unknown' else 'settled' end,
      case n when 4 then 0 when 6 then null when 8 then 25 else 125 end,
      moment + case n when 7 then interval '-2 days' when 8 then interval '-1 hour'
        when 9 then interval '-31 days' when 10 then interval '1 hour' else interval '-1 minute' end
    from generate_series(1,12) n returning id,created_at,actual_tokens
  )
  insert into public.ai_groq_request_receipts(reservation_id,completion_id,http_status,prompt_tokens,
    completion_tokens,total_tokens,response_model,cached_prompt_tokens,recorded_at)
  select seeded.id,case when n<>4 then 'chatcmpl-'||suffix||n end,case when n=4 then 401 else 200 end,
    case when n in (4,8) then 0 else 100 end,case when n=4 then 0 else 25 end,seeded.actual_tokens,
    case n when 3 then 'unsupported-model' when 4 then null else prefix end,
    case n when 1 then 26 when 5 then 0 when 11 then 0 end,
    case n when 12 then moment+interval '1 hour' else seeded.created_at end
  from seeded join generate_series(1,12) n on seeded.id=md5(prefix||n)::uuid where n<>6;

  set local role service_role;
  summary := public.read_platform_subscription_portfolio(owner_id)->'groqListCost';
  if summary is distinct from jsonb_build_object('currency','USD','basis','groq_on_demand_list',
    'totalRequests',9,'pricedRequests',4,'rangedRequests',1,'unpricedRequests',4,'zeroTokenRequests',1,
    'lowerPicoUsd','76920000','upperPicoUsd','84920000')
  then raise exception 'Owner estimate failed: %',summary; end if;
  summary := public.read_platform_subscription_portfolio(staff_id)->'groqListCost';
  if summary is distinct from jsonb_build_object('currency','USD','basis','groq_on_demand_list',
    'totalRequests',8,'pricedRequests',3,'rangedRequests',1,'unpricedRequests',4,'zeroTokenRequests',1,
    'lowerPicoUsd','50920000','upperPicoUsd','58920000')
  then raise exception 'Co-founder estimate failed: %',summary; end if;
  reset role;

  if not exists (select from public.platform_team_subscription_portfolio_audit
    where actor_user_id=staff_id and scope_ids=array[primary_scope])
    or has_function_privilege('service_role','public.estimate_scoped_funded_groq_list_cost(text[],timestamptz)','execute')
    or has_table_privilege('service_role','public.groq_list_rate_versions','update')
  then raise exception 'Cost estimate lost audit attribution or allowed a bypass'; end if;

  update public.platform_team_workspace_scopes set revoked_at=clock_timestamp()
    where user_id=staff_id and brand_id=prefix;
  set local role service_role;
  summary := public.read_platform_subscription_portfolio(staff_id)->'groqListCost';
  if summary->>'totalRequests' is distinct from '0'
    or summary->'lowerPicoUsd' is distinct from 'null'::jsonb
    or summary->'upperPicoUsd' is distinct from 'null'::jsonb
  then raise exception 'Cost estimate was exposed after revocation: %',summary; end if;
  reset role;
end $$;
