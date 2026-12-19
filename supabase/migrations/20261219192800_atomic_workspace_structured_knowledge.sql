-- Publish a structured item and its retrieval chunks together after verifying
-- the current editing role under the workspace and subscription locks.
create function public.mutate_workspace_structured_knowledge(
  p_actor text, p_brand_id text, p_item_id text, p_type text, p_action text,
  p_expected_updated_at timestamptz, p_item jsonb, p_chunks jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  current_item public.structured_knowledge%rowtype;
  item public.structured_knowledge%rowtype;
  removed_chunks integer;
begin
  if p_type is null or p_type not in ('faq','policy')
    or p_action is null or p_action not in ('create','update','delete')
    or nullif(p_item_id,'') is null
    or (p_action = 'update' and p_expected_updated_at is null)
    or (p_action <> 'delete' and (jsonb_typeof(p_item) is distinct from 'object'
      or jsonb_typeof(p_chunks) is distinct from 'array'))
  then return jsonb_build_object('status','invalid'); end if;

  if coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return jsonb_build_object('status','denied'); end if;
  perform 1 from public.billing_subscriptions where brand_id=p_brand_id for share;
  perform 1 from public.brands where id=p_brand_id and is_active for update;
  if not found or coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return jsonb_build_object('status','denied'); end if;

  if p_action <> 'create' then
    select * into current_item from public.structured_knowledge
    where brand_id=p_brand_id and id=p_item_id and type=p_type for update;
    if not found then return jsonb_build_object('status','not_found'); end if;
    if p_expected_updated_at is not null and current_item.updated_at is distinct from p_expected_updated_at then
      return jsonb_build_object('status','conflict');
    end if;
  end if;

  if p_action = 'delete' then
    delete from public.structured_knowledge where id=p_item_id and brand_id=p_brand_id and type=p_type;
  else
    item := jsonb_populate_record(null::public.structured_knowledge,p_item);
    if p_action = 'create' then
      insert into public.structured_knowledge (id,brand_id,type,source,question,answer,policy_type,title,content,tags,metadata)
      values (p_item_id,p_brand_id,p_type,'manual',item.question,item.answer,item.policy_type,
        item.title,item.content,item.tags,item.metadata)
      returning * into item;
    else
      update public.structured_knowledge
      set question=item.question,answer=item.answer,policy_type=item.policy_type,title=item.title,
        content=item.content,tags=item.tags,updated_at=greatest(clock_timestamp(),current_item.updated_at+interval '1 microsecond')
      where id=p_item_id and brand_id=p_brand_id and type=p_type
      returning * into item;
    end if;
  end if;

  delete from public.knowledge_chunks where brand_id=p_brand_id and source_id=p_item_id and source_type=p_type;
  get diagnostics removed_chunks = row_count;
  if p_action = 'delete' then
    return jsonb_build_object('status','ok','deletedChunks',removed_chunks);
  end if;

  insert into public.knowledge_chunks (id,brand_id,document_id,source_id,source_type,text,metadata,embedding,embedding_v3)
  select chunk.id,p_brand_id,p_item_id,p_item_id,p_type,chunk.text,
    chunk.metadata || jsonb_build_object(
      'brand_id',p_brand_id,'brandId',p_brand_id,'documentId',p_item_id,
      'source_id',p_item_id,'sourceId',p_item_id,'source_type',p_type,'sourceType',p_type
    ),chunk.embedding,chunk.embedding_v3
  from jsonb_populate_recordset(null::public.knowledge_chunks,p_chunks) chunk;

  return jsonb_build_object('status','ok','item',to_jsonb(item));
end;
$$;

revoke all on function public.mutate_workspace_structured_knowledge(text,text,text,text,text,timestamptz,jsonb,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.mutate_workspace_structured_knowledge(text,text,text,text,text,timestamptz,jsonb,jsonb)
  to service_role;
