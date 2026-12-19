-- Pending uploads remain private. Publication consumes the upload claim;
-- replacement and deletion atomically enqueue cleanup of retired originals.
create table public.workspace_knowledge_file_queue (
  brand_id text not null,
  stored_file_name text not null,
  kind text not null check (kind in ('upload','delete')),
  due_at timestamptz not null,
  lease_id uuid,
  lease_until timestamptz,
  attempts integer not null default 0 check (attempts between 0 and 10),
  primary key (brand_id,stored_file_name),
  check (brand_id ~ '^[a-z0-9-]+$'),
  check (stored_file_name ~ '^[a-zA-Z0-9._-]+$' and stored_file_name not in ('.','..')),
  check ((lease_id is null) = (lease_until is null))
);

create index workspace_knowledge_file_queue_due_idx
  on public.workspace_knowledge_file_queue (due_at,brand_id,stored_file_name);
create index workspace_knowledge_document_file_idx
  on public.knowledge_documents (brand_id,stored_file_name);

alter table public.workspace_knowledge_file_queue enable row level security;
revoke all on public.workspace_knowledge_file_queue from public,anon,authenticated,service_role;

create function public.reserve_workspace_knowledge_file(p_actor text,p_brand_id text,p_file text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_file is null or p_file !~ '^doc_[0-9]+_[a-f0-9]{12}\.(pdf|docx|txt)$'
    or coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return false; end if;

  perform 1 from public.billing_subscriptions where brand_id=p_brand_id for share;
  perform 1 from public.brands where id=p_brand_id and is_active for update;
  if not found or coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return false; end if;

  if exists (select 1 from public.knowledge_documents where brand_id=p_brand_id and stored_file_name=p_file) then
    return false;
  end if;
  insert into public.workspace_knowledge_file_queue (brand_id,stored_file_name,kind,due_at)
    values (p_brand_id,p_file,'upload',clock_timestamp()+interval '15 minutes')
    on conflict do nothing;
  return found;
end $$;

create function public.mutate_workspace_knowledge_document(
  p_actor text,p_brand_id text,p_action text,p_previous_id text,p_document jsonb,p_chunks jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  previous public.knowledge_documents%rowtype;
  doc public.knowledge_documents%rowtype;
  removed integer := 0;
begin
  if p_action is null or p_action not in ('publish','delete')
    or (p_action='delete' and nullif(p_previous_id,'') is null)
    or (p_action='publish' and (jsonb_typeof(p_document) is distinct from 'object'
      or jsonb_typeof(p_chunks) is distinct from 'array'))
  then return jsonb_build_object('status','invalid'); end if;

  if coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return jsonb_build_object('status','denied'); end if;
  perform 1 from public.billing_subscriptions where brand_id=p_brand_id for share;
  perform 1 from public.brands where id=p_brand_id and is_active for update;
  if not found or coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return jsonb_build_object('status','denied'); end if;

  if p_previous_id is not null then
    select * into previous from public.knowledge_documents where brand_id=p_brand_id and document_id=p_previous_id;
    if not found then
      return jsonb_build_object('status',case when p_action='publish' then 'conflict' else 'not_found' end);
    end if;
  end if;

  if p_action='publish' then
    doc := jsonb_populate_record(null::public.knowledge_documents,p_document);
    if doc.document_id is null or doc.document_id !~ '^doc_[0-9]+_[a-f0-9]{12}$'
      or doc.extension is null or doc.extension not in ('pdf','docx','txt')
      or doc.stored_file_name is distinct from doc.document_id||'.'||doc.extension
      or doc.chunk_count is distinct from jsonb_array_length(p_chunks) or doc.chunk_count < 1
    then return jsonb_build_object('status','invalid'); end if;
    delete from public.workspace_knowledge_file_queue
    where brand_id=p_brand_id and stored_file_name=doc.stored_file_name and kind='upload'
      and lease_id is null and due_at>clock_timestamp();
    if not found then return jsonb_build_object('status','upload_expired'); end if;

    insert into public.knowledge_documents (
      document_id,brand_id,title,source_name,stored_file_name,mime_type,extension,size_bytes,uploaded_at,chunk_count,extraction
    ) values (doc.document_id,p_brand_id,doc.title,doc.source_name,doc.stored_file_name,doc.mime_type,doc.extension,
      doc.size_bytes,doc.uploaded_at,doc.chunk_count,doc.extraction);

    insert into public.knowledge_chunks (id,brand_id,document_id,source_id,source_type,text,metadata,embedding,embedding_v3)
    select chunk.id,p_brand_id,doc.document_id,doc.document_id,'document',chunk.text,
      chunk.metadata || jsonb_build_object(
        'brand_id',p_brand_id,'brandId',p_brand_id,'documentId',doc.document_id,
        'source_id',doc.document_id,'sourceId',doc.document_id,'source_type','document','sourceType','document'
      ),chunk.embedding,chunk.embedding_v3
    from jsonb_populate_recordset(null::public.knowledge_chunks,p_chunks) chunk;
  end if;

  if p_previous_id is not null then
    delete from public.knowledge_chunks where brand_id=p_brand_id and document_id=p_previous_id;
    get diagnostics removed = row_count;
    delete from public.knowledge_documents where brand_id=p_brand_id and document_id=p_previous_id;
    if previous.stored_file_name ~ '^[a-zA-Z0-9._-]+$' and previous.stored_file_name not in ('.','..')
      and not exists (select 1 from public.knowledge_documents
        where brand_id=p_brand_id and stored_file_name=previous.stored_file_name) then
      insert into public.workspace_knowledge_file_queue (brand_id,stored_file_name,kind,due_at)
      values (p_brand_id,previous.stored_file_name,'delete',clock_timestamp())
      on conflict do nothing;
    end if;
  end if;
  return jsonb_build_object('status','ok','deletedChunks',removed);
end $$;

create function public.claim_workspace_knowledge_file_cleanup(p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  work public.workspace_knowledge_file_queue%rowtype;
begin
  if p_lease is null then return null; end if;
  with candidate as (
    select q.brand_id,q.stored_file_name
    from public.workspace_knowledge_file_queue q
    where q.due_at <= statement_timestamp() and (q.lease_until is null or q.lease_until <= statement_timestamp())
      and not exists (select 1 from public.knowledge_documents d
        where d.brand_id=q.brand_id and d.stored_file_name=q.stored_file_name)
    order by q.due_at,q.brand_id,q.stored_file_name
    limit 1 for update skip locked
  )
  update public.workspace_knowledge_file_queue q
  set lease_id=p_lease,lease_until=clock_timestamp()+interval '2 minutes'
  from candidate c where q.brand_id=c.brand_id and q.stored_file_name=c.stored_file_name
  returning q.* into work;
  if not found then return null; end if;
  return jsonb_build_object('brandId',work.brand_id,'storedFileName',work.stored_file_name);
end $$;

create function public.finish_workspace_knowledge_file_cleanup(
  p_brand_id text,p_file text,p_lease uuid,p_removed boolean
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  work public.workspace_knowledge_file_queue%rowtype;
begin
  if p_removed is null or p_lease is null then return false; end if;
  select * into work from public.workspace_knowledge_file_queue
  where brand_id=p_brand_id and stored_file_name=p_file and lease_id=p_lease for update;
  if not found then return false; end if;

  if p_removed and work.kind='delete' then
    delete from public.workspace_knowledge_file_queue where brand_id=p_brand_id and stored_file_name=p_file;
  elsif p_removed then
    -- Sweep abandoned uploads a second time to catch a delayed storage write.
    update public.workspace_knowledge_file_queue set kind='delete',attempts=0,
      due_at=clock_timestamp()+interval '15 minutes',lease_id=null,lease_until=null
    where brand_id=p_brand_id and stored_file_name=p_file;
  else
    update public.workspace_knowledge_file_queue set attempts=least(work.attempts+1,10),
      due_at=clock_timestamp()+make_interval(mins => 1 << least(work.attempts,6)),
      lease_id=null,lease_until=null
    where brand_id=p_brand_id and stored_file_name=p_file;
  end if;
  return true;
end $$;

revoke all on function public.reserve_workspace_knowledge_file(text,text,text),
  public.mutate_workspace_knowledge_document(text,text,text,text,jsonb,jsonb),
  public.claim_workspace_knowledge_file_cleanup(uuid),
  public.finish_workspace_knowledge_file_cleanup(text,text,uuid,boolean)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_workspace_knowledge_file(text,text,text),
  public.mutate_workspace_knowledge_document(text,text,text,text,jsonb,jsonb),
  public.claim_workspace_knowledge_file_cleanup(uuid),
  public.finish_workspace_knowledge_file_cleanup(text,text,uuid,boolean)
  to service_role;
