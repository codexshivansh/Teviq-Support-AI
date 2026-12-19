do $$
declare
  brand text := 'qa-structured-write-' || gen_random_uuid();
  foreign_brand text := brand || '-foreign';
  owner_id text := brand || '-owner';
  admin_id text := brand || '-admin';
  viewer_id text := brand || '-viewer';
  subscription uuid := gen_random_uuid();
  faq_id text := brand || '-faq';
  policy_id text := brand || '-policy';
  chunk_id text := brand || '-chunk';
  content jsonb := '{"question":"Example question","answer":"Original answer","tags":[],"metadata":{}}';
  chunks jsonb;
  first_write jsonb;
  updated jsonb;
  revision timestamptz;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Structured write QA','fashion','English',true),
    (foreign_brand,'Foreign structured write QA','fashion','English',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
  values (owner_id,brand,owner_id);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,admin_id,'admin','active'),(brand,viewer_id,'viewer','active');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,access_started_at)
  values (subscription,brand,owner_id,'starter-test-v1','fixture',99900,'INR','["widget"]',30,30000,
    'fixture',date_trunc('second',now()));
  insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
  select gen_random_uuid(),brand,id,access_started_at,least(trial_ends_at,access_started_at+interval '72 hours'),
    'trial',100000 from public.billing_subscriptions where id=subscription;
  chunks := jsonb_build_array(jsonb_build_object('id',chunk_id,'text','Original answer','metadata','{}'::jsonb));

  set local role service_role;
  if public.mutate_workspace_structured_knowledge(viewer_id,brand,faq_id,'faq','create',null,content,chunks)->>'status'
    is distinct from 'denied'
    or public.mutate_workspace_structured_knowledge(admin_id,foreign_brand,faq_id,'faq','create',null,content,chunks)->>'status'
    is distinct from 'denied'
  then raise exception 'Knowledge mutation crossed a role or tenant boundary'; end if;
  first_write := public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','create',null,content,chunks);
  revision := (first_write->'item'->>'updated_at')::timestamptz;
  if first_write->>'status' is distinct from 'ok' or revision is null
    or first_write->'item'->>'brand_id' is distinct from brand
  then raise exception 'Operational admin could not publish FAQ'; end if;

  begin
    perform public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','update',revision,
      jsonb_set(content,'{answer}','"Failed publication"'),chunks || chunks);
    raise exception 'Invalid chunk batch should have aborted the whole publication';
  exception when unique_violation then null;
  end;
  reset role;
  if not exists (select 1 from public.structured_knowledge where id=faq_id and updated_at=revision and answer='Original answer')
    or not exists (select 1 from public.knowledge_chunks where id=chunk_id and brand_id=brand and text='Original answer')
  then raise exception 'Partial content was published or the original chunks were lost'; end if;

  set local role service_role;
  updated := public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','update',revision,
    jsonb_set(content,'{answer}','"Updated answer"'),jsonb_set(chunks,'{0,text}','"Updated answer"'));
  if updated->>'status' is distinct from 'ok'
    or (updated->'item'->>'updated_at')::timestamptz <= revision
    or public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','update',revision,content,chunks)->>'status'
    is distinct from 'conflict'
    or public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','delete',revision,null,null)->>'status'
    is distinct from 'conflict'
  then raise exception 'Knowledge revision protections failed'; end if;
  if not public.change_workspace_team_member_status(brand,owner_id,admin_id,'suspended')
    or public.mutate_workspace_structured_knowledge(admin_id,brand,faq_id,'faq','delete',null,null,null)->>'status'
    is distinct from 'denied'
  then raise exception 'Suspended editor could still mutate knowledge'; end if;

  if public.mutate_workspace_structured_knowledge(owner_id,brand,faq_id,'policy','delete',null,null,null)->>'status'
    is distinct from 'not_found'
    or public.mutate_workspace_structured_knowledge(owner_id,brand,faq_id,'faq','delete',null,null,null)
    is distinct from '{"status":"ok","deletedChunks":1}'::jsonb
  then raise exception 'Exact type matching or atomic deletion failed'; end if;

  if public.mutate_workspace_structured_knowledge(owner_id,brand,policy_id,'policy','create',null,
    '{"policy_type":"shipping","title":"Shipping","content":"Shipping policy.","tags":[],"metadata":{}}',chunks)->>'status'
    is distinct from 'ok'
    or public.mutate_workspace_structured_knowledge(owner_id,brand,policy_id,'policy','delete',null,null,null)
    is distinct from '{"status":"ok","deletedChunks":1}'::jsonb
  then raise exception 'Owner could not publish and delete a policy'; end if;

  reset role;
  if exists (select 1 from public.structured_knowledge where brand_id=brand)
    or exists (select 1 from public.knowledge_chunks where brand_id=brand)
    or has_function_privilege('authenticated',
      'public.mutate_workspace_structured_knowledge(text,text,text,text,text,timestamptz,jsonb,jsonb)','execute')
    or has_function_privilege('anon',
      'public.mutate_workspace_structured_knowledge(text,text,text,text,text,timestamptz,jsonb,jsonb)','execute')
  then raise exception 'Knowledge mutation left data behind or an unprivileged RPC grant'; end if;
end $$;
