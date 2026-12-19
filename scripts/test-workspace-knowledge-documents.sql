do $$
declare
  brand text := 'qa-document-write-' || gen_random_uuid();
  other text := brand || '-other';
  owner_id text := brand || '-owner';
  admin_id text := brand || '-admin';
  viewer_id text := brand || '-viewer';
  subscription uuid := gen_random_uuid();
  old_id text := 'doc_1918000001_a11111111111';
  new_id text := 'doc_1918000002_b22222222222';
  stale_id text := 'doc_1918000003_c33333333333';
  lease uuid := gen_random_uuid();
  retry_lease uuid := gen_random_uuid();
  item jsonb;
  chunks jsonb;
  work jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Document write QA','fashion','English',true),(other,'Foreign write QA','fashion','English',true);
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

  item := jsonb_build_object('document_id',old_id,'title','Fixture title','source_name','fixture.txt',
    'stored_file_name',old_id||'.txt','mime_type','text/plain','extension','txt',
    'size_bytes',20,'uploaded_at',clock_timestamp(),'chunk_count',1,'extraction','{}'::jsonb);
  chunks := jsonb_build_array(jsonb_build_object('id',brand||'-chunk-a','text','Original indexed text','metadata','{}'::jsonb));

  set local role service_role;
  if public.reserve_workspace_knowledge_file(viewer_id,brand,old_id||'.txt')
    or public.reserve_workspace_knowledge_file(admin_id,other,old_id||'.txt')
    or not public.reserve_workspace_knowledge_file(admin_id,brand,old_id||'.txt')
    or public.reserve_workspace_knowledge_file(admin_id,brand,old_id||'.txt')
    or public.mutate_workspace_knowledge_document(admin_id,brand,'publish',null,item,chunks)->>'status'
         is distinct from 'ok'
    or not public.reserve_workspace_knowledge_file(admin_id,brand,new_id||'.txt')
    or not public.reserve_workspace_knowledge_file(admin_id,brand,stale_id||'.txt')
  then raise exception 'Workspace role, file reservation or first publication failed'; end if;

  item := item || jsonb_build_object('document_id',new_id,'stored_file_name',new_id||'.txt');
  begin
    perform public.mutate_workspace_knowledge_document(admin_id,brand,'publish',old_id,
      item || '{"chunk_count":2}', chunks || chunks);
    raise exception 'Duplicate chunks should abort the document replacement';
  exception when unique_violation then null;
  end;

  reset role;
  if not exists (select 1 from public.knowledge_documents where brand_id=brand and document_id=old_id)
    or not exists (select 1 from public.knowledge_chunks where brand_id=brand and document_id=old_id)
    or not exists (select 1 from public.workspace_knowledge_file_queue
      where brand_id=brand and stored_file_name=new_id||'.txt' and kind='upload')
    or exists (select 1 from public.knowledge_documents where brand_id=brand and document_id=new_id)
  then raise exception 'Failed replacement changed the original document or lost the cleanup reservation'; end if;

  set local role service_role;
  if public.mutate_workspace_knowledge_document(admin_id,brand,'publish',old_id,item,
      jsonb_set(chunks,'{0,id}',to_jsonb(brand||'-chunk-b')))->>'status' is distinct from 'ok'
    or public.mutate_workspace_knowledge_document(admin_id,brand,'publish',old_id,
      item || jsonb_build_object('document_id',stale_id,'stored_file_name',stale_id||'.txt'),chunks)->>'status'
        is distinct from 'conflict'
    or not public.change_workspace_team_member_status(brand,owner_id,admin_id,'suspended')
    or public.mutate_workspace_knowledge_document(admin_id,brand,'delete',new_id,null,null)->>'status'
        is distinct from 'denied'
    or public.mutate_workspace_knowledge_document(owner_id,brand,'delete',new_id,null,null)
        is distinct from '{"status":"ok","deletedChunks":1}'::jsonb
  then raise exception 'Overwrite, stale revision, or revoked editor was handled incorrectly'; end if;

  reset role;
  if exists (select 1 from public.knowledge_documents where brand_id=brand)
    or exists (select 1 from public.knowledge_chunks where brand_id=brand)
    or (select count(*) from public.workspace_knowledge_file_queue where brand_id=brand and kind='delete') <> 2
  then raise exception 'Expected immediate index removal and deferred original-file cleanup'; end if;

  -- Give these rollback fixtures an earlier deadline than any preexisting work.
  update public.workspace_knowledge_file_queue set due_at=clock_timestamp()-interval '1 year'
    where brand_id=brand and stored_file_name=stale_id||'.txt';
  set local role service_role;
  if public.mutate_workspace_knowledge_document(owner_id,brand,'publish',null,
      item || jsonb_build_object('document_id',stale_id,'stored_file_name',stale_id||'.txt'),chunks)->>'status'
        is distinct from 'upload_expired'
  then raise exception 'Expired upload could be published'; end if;
  work := public.claim_workspace_knowledge_file_cleanup(lease);
  if work is distinct from jsonb_build_object('brandId',brand,'storedFileName',stale_id||'.txt')
    or public.finish_workspace_knowledge_file_cleanup(brand,stale_id||'.txt',retry_lease,true)
    or not public.finish_workspace_knowledge_file_cleanup(brand,stale_id||'.txt',lease,false)
  then raise exception 'Cleanup claim/retry fence failed'; end if;
  reset role;
  if not exists (select 1 from public.workspace_knowledge_file_queue
    where brand_id=brand and stored_file_name=stale_id||'.txt' and attempts=1 and lease_id is null and due_at>now())
  then raise exception 'Failed storage cleanup was not retained for retry'; end if;

  update public.workspace_knowledge_file_queue set due_at=clock_timestamp()-interval '1 year'
    where brand_id=brand and stored_file_name=stale_id||'.txt';
  set local role service_role;
  work := public.claim_workspace_knowledge_file_cleanup(retry_lease);
  if work->>'storedFileName' is distinct from stale_id||'.txt'
    or not public.finish_workspace_knowledge_file_cleanup(brand,stale_id||'.txt',retry_lease,true)
  then raise exception 'Late-upload follow-up was not scheduled'; end if;
  reset role;
  if not exists (select 1 from public.workspace_knowledge_file_queue
    where brand_id=brand and stored_file_name=stale_id||'.txt' and kind='delete' and due_at>now())
    or has_function_privilege('authenticated','public.claim_workspace_knowledge_file_cleanup(uuid)','execute')
    or has_table_privilege('service_role','public.workspace_knowledge_file_queue','DELETE')
  then raise exception 'Cleanup ledger state or direct role grants are invalid'; end if;
end $$;
