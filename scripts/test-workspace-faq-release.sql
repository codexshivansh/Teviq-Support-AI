do $$
declare
  brand text := 'qa-faq-release-' || gen_random_uuid();
  foreign_brand text := brand || '-foreign';
  owner_id text := brand || '-owner';
  foreign_owner text := brand || '-foreign-owner';
  first_id text := brand || '-first';
  second_id text := brand || '-second';
  first_entry jsonb;
  second_entry jsonb;
  release jsonb;
  outcome jsonb;
  revision timestamptz;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values(brand,'FAQ release QA','fashion','English',true),(foreign_brand,'Other QA','fashion','English',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
  values(owner_id,brand,owner_id),(foreign_owner,foreign_brand,foreign_owner);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values(brand,foreign_owner,'admin','active');
  insert into public.structured_knowledge(id,brand_id,type,question,answer)
  values(second_id,brand,'faq','Existing question?','Original answer'),
    (brand||'-custom',brand,'faq','Unrelated question?','Preserve this'),
    (foreign_brand||'-custom',foreign_brand,'faq','Existing question?','Other tenant');
  select updated_at into strict revision from public.structured_knowledge where id=second_id;
  first_entry := jsonb_build_object('id',first_id,'item','{"question":"New question?","answer":"New answer","tags":[],"metadata":{}}'::jsonb,
    'chunks',jsonb_build_array(jsonb_build_object('id',first_id||'-chunk','text','New chunk',
      'metadata','{"question":"New question?"}'::jsonb)));
  second_entry := jsonb_build_object('id',second_id,'expected_updated_at',revision,
    'item','{"question":"Existing question?","answer":"Approved answer","tags":[],"metadata":{}}'::jsonb,
    'chunks',jsonb_build_array(jsonb_build_object('id',second_id||'-chunk','text','Approved chunk',
      'metadata','{"question":"Existing question?"}'::jsonb)));
  release := jsonb_build_array(first_entry,second_entry);

  set local role service_role;
  if public.publish_workspace_faq_release(foreign_owner,brand,release)->>'status' is distinct from 'denied'
    or public.publish_workspace_faq_release(owner_id,foreign_brand,release)->>'status' is distinct from 'denied'
    or public.publish_workspace_faq_release(owner_id,brand,jsonb_build_array(first_entry,first_entry))->>'status'
      is distinct from 'invalid'
  then raise exception 'FAQ release did not enforce exact owner or batch uniqueness'; end if;
  if public.publish_workspace_faq_release(owner_id,brand,jsonb_set(release,'{1,expected_updated_at}',
      to_jsonb(revision-interval '1 second')))->>'status' is distinct from 'conflict'
  then raise exception 'FAQ release did not detect a stale second revision'; end if;
  reset role;
  if exists (select from public.structured_knowledge where id=first_id)
    or exists (select from public.knowledge_chunks where source_id=first_id)
    or not exists (select from public.structured_knowledge where id=second_id and answer='Original answer')
  then raise exception 'A rejected batch left partial FAQ or index changes'; end if;

  set local role service_role;
  outcome := public.publish_workspace_faq_release(owner_id,brand,release);
  if outcome->>'status' is distinct from 'ok' or jsonb_array_length(outcome->'changes') <> 2
  then raise exception 'Expected one new FAQ and one updated FAQ'; end if;
  reset role;
  if (select count(*) from public.structured_knowledge where brand_id=brand) <> 3
    or not exists (select from public.structured_knowledge where id=second_id and answer='Approved answer')
    or not exists (select from public.structured_knowledge where id=brand||'-custom' and answer='Preserve this')
    or not exists (select from public.structured_knowledge where brand_id=foreign_brand and answer='Other tenant')
    or (select count(*) from public.knowledge_chunks where brand_id=brand and source_id in(first_id,second_id)) <> 2
  then raise exception 'FAQ release failed to preserve unrelated records or update the exact index'; end if;
  select updated_at into strict revision from public.structured_knowledge where id=first_id;
  first_entry := first_entry || jsonb_build_object('expected_updated_at',revision);
  select updated_at into strict revision from public.structured_knowledge where id=second_id;
  second_entry := second_entry || jsonb_build_object('expected_updated_at',revision);
  release := jsonb_build_array(first_entry,second_entry);

  set local role service_role;
  if public.publish_workspace_faq_release(owner_id,brand,release)
    is distinct from '{"status":"ok","changes":[]}'::jsonb
  then raise exception 'A clean retry should avoid changing any revision or chunk'; end if;
  reset role;
  update public.knowledge_chunks set text='Obsolete chunk' where source_id=second_id and brand_id=brand;
  set local role service_role;
  outcome := public.publish_workspace_faq_release(owner_id,brand,release);
  if outcome->>'status' is distinct from 'ok' or jsonb_array_length(outcome->'changes') <> 1
    or outcome->'changes'->0->>'id' is distinct from second_id
  then raise exception 'A stale index was not repaired in the same transaction'; end if;
  reset role;
  if not exists (select from public.knowledge_chunks where source_id=second_id and text='Approved chunk')
    or has_function_privilege('anon','public.publish_workspace_faq_release(text,text,jsonb)','EXECUTE')
    or has_function_privilege('authenticated','public.publish_workspace_faq_release(text,text,jsonb)','EXECUTE')
  then raise exception 'FAQ release repair or RPC isolation failed'; end if;
end $$;
