-- Scope a coordinated FAQ release to the current workspace owner. Reuse the
-- existing atomic editor for FAQ rows and retrieval chunks.
create function public.publish_workspace_faq_release(p_actor text, p_brand_id text, p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  item jsonb;
  chunks jsonb;
  existing public.structured_knowledge%rowtype;
  matches text[];
  faq_id text;
  revision timestamptz;
  outcome jsonb;
  changes jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_batch) is distinct from 'array' then
    return jsonb_build_object('status','invalid');
  end if;
  if jsonb_array_length(p_batch) not between 1 and 50 or exists (
    select 1 from jsonb_array_elements(p_batch) row
    group by lower(btrim(row->'item'->>'question')) having count(*) > 1
  ) then return jsonb_build_object('status','invalid'); end if;

  if public.workspace_team_role(p_actor,p_brand_id) is distinct from 'owner' then
    return jsonb_build_object('status','denied');
  end if;
  perform 1 from public.billing_subscriptions where brand_id=p_brand_id for share;
  perform 1 from public.brands where id=p_brand_id and is_active for update;
  if not found then return jsonb_build_object('status','denied'); end if;
  perform 1 from public.client_workspace_owners
    where brand_id=p_brand_id and owner_user_id=p_actor for share;
  if not found or public.workspace_team_role(p_actor,p_brand_id) is distinct from 'owner' then
    return jsonb_build_object('status','denied');
  end if;

  for entry in select value from jsonb_array_elements(p_batch) loop
    item := entry->'item';
    chunks := entry->'chunks';
    faq_id := nullif(entry->>'id','');
    revision := (entry->>'expected_updated_at')::timestamptz;
    if faq_id is null or nullif(btrim(item->>'question'),'') is null
      or nullif(btrim(item->>'answer'),'') is null
      or jsonb_typeof(item->'tags') is distinct from 'array'
      or jsonb_typeof(item->'metadata') is distinct from 'object'
      or jsonb_typeof(chunks) is distinct from 'array'
      or jsonb_array_length(chunks) = 0
    then raise sqlstate 'PFAQ2'; end if;

    select array_agg(id) into matches from public.structured_knowledge
      where brand_id=p_brand_id and type='faq'
        and lower(btrim(regexp_replace(question,'[[:space:]]+',' ','g')))
          = lower(btrim(regexp_replace(item->>'question','[[:space:]]+',' ','g')));
    if revision is null then
      if matches is not null then raise sqlstate 'PFAQ1'; end if;
    else
      if matches is distinct from array[faq_id] then raise sqlstate 'PFAQ1'; end if;
      select * into existing from public.structured_knowledge
        where brand_id=p_brand_id and type='faq' and id=faq_id for update;
      if not found or existing.updated_at is distinct from revision then raise sqlstate 'PFAQ1'; end if;
      if existing.question=item->>'question' and existing.answer=item->>'answer' and existing.tags=item->'tags'
        and (select jsonb_agg(jsonb_build_array(id,text,document_id,metadata->>'question') order by id)
          from public.knowledge_chunks where brand_id=p_brand_id and source_type='faq' and source_id=faq_id)
          = (select jsonb_agg(jsonb_build_array(row->>'id',row->>'text',faq_id,item->>'question') order by row->>'id')
             from jsonb_array_elements(chunks) row)
      then continue; end if;
    end if;

    outcome := public.mutate_workspace_structured_knowledge(p_actor,p_brand_id,faq_id,'faq',
      case when revision is null then 'create' else 'update' end,revision,item,chunks);
    if outcome->>'status' is distinct from 'ok' then raise sqlstate 'PFAQ1'; end if;
    changes := changes || jsonb_build_array(jsonb_build_object('id',faq_id,'action',
      case when revision is null then 'create' else 'update' end));
  end loop;
  return jsonb_build_object('status','ok','changes',changes);
exception
  when sqlstate 'PFAQ1' then return jsonb_build_object('status','conflict');
  when sqlstate 'PFAQ2' then return jsonb_build_object('status','invalid');
end;
$$;

revoke all on function public.publish_workspace_faq_release(text,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.publish_workspace_faq_release(text,text,jsonb) to service_role;
