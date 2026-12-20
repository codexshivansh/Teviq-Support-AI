create table teviq_billing_private.widget_chat_operations (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete cascade,
  customer_id text not null,
  request_id uuid not null,
  request_fingerprint text not null check (request_fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  response jsonb,
  response_status integer,
  unique (brand_id,customer_id,request_id),
  check ((response is null and response_status is null) or
    (response is not null and response_status is not null and response_status between 200 and 599
      and jsonb_typeof(response)='object' and octet_length(response::text)<=65536))
);
create index widget_chat_operations_expiry_idx on teviq_billing_private.widget_chat_operations(expires_at,id);
alter table teviq_billing_private.widget_chat_operations enable row level security;
revoke all on teviq_billing_private.widget_chat_operations from public,anon,authenticated,service_role;

create table teviq_billing_private.erased_widget_sessions (
  brand_id text not null references public.brands(id) on delete cascade,
  customer_digest bytea not null,
  expires_at timestamptz not null,
  primary key (brand_id,customer_digest)
);
create index erased_widget_sessions_expiry_idx on teviq_billing_private.erased_widget_sessions(expires_at,brand_id,customer_digest);
alter table teviq_billing_private.erased_widget_sessions enable row level security;
revoke all on teviq_billing_private.erased_widget_sessions from public,anon,authenticated,service_role;

create function public.claim_widget_chat_operation(
  p_brand text,p_customer text,p_request uuid,p_fingerprint text,p_expires_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  operation teviq_billing_private.widget_chat_operations%rowtype;
begin
  if p_customer is null or p_customer !~ '^widget_[0-9a-f-]{36}$' or p_request is null or
    p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' or p_expires_at is null or
    p_expires_at<=statement_timestamp() or p_expires_at>statement_timestamp()+interval '24 hours' then
    raise exception 'invalid_widget_operation';
  end if;
  perform 1 from public.brands where id=p_brand and is_active for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  if exists(select from teviq_billing_private.erased_widget_sessions where brand_id=p_brand
    and customer_digest=sha256(convert_to(p_customer,'UTF8')) and expires_at>statement_timestamp()) then
    return jsonb_build_object('state','erased');
  end if;
  insert into teviq_billing_private.widget_chat_operations(brand_id,customer_id,request_id,request_fingerprint,expires_at)
  values(p_brand,p_customer,p_request,p_fingerprint,p_expires_at)
  on conflict (brand_id,customer_id,request_id) do nothing returning * into operation;
  if found then return jsonb_build_object('state','started','id',operation.id); end if;

  select * into strict operation from teviq_billing_private.widget_chat_operations
    where brand_id=p_brand and customer_id=p_customer and request_id=p_request;
  if operation.request_fingerprint<>p_fingerprint or operation.expires_at<>p_expires_at then
    return jsonb_build_object('state','conflict');
  end if;
  if operation.response is null then return jsonb_build_object('state','processing'); end if;
  return jsonb_build_object('state','completed','status',operation.response_status,'body',operation.response);
end;
$$;

create function public.finish_widget_chat_operation(
  p_id uuid,p_brand text,p_customer text,p_response jsonb,p_status integer
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_response is null or p_status is null then raise exception 'invalid_widget_response'; end if;
  update teviq_billing_private.widget_chat_operations set response=p_response,response_status=p_status
    where id=p_id and brand_id=p_brand and customer_id=p_customer and response is null
      and expires_at>statement_timestamp();
  return found;
end;
$$;

create function public.purge_expired_widget_chat_operations()
returns integer language plpgsql security definer set search_path = '' as $$
declare
  removed integer;
  expired_sessions integer;
begin
  with expired as (
    select id from teviq_billing_private.widget_chat_operations
      where expires_at<=statement_timestamp() order by expires_at,id limit 10000 for update skip locked
  )
  delete from teviq_billing_private.widget_chat_operations operation using expired where operation.id=expired.id;
  get diagnostics removed = row_count;
  with expired as (
    select brand_id,customer_digest from teviq_billing_private.erased_widget_sessions
      where expires_at<=statement_timestamp() order by expires_at,brand_id,customer_digest
      limit 10000 for update skip locked
  )
  delete from teviq_billing_private.erased_widget_sessions tombstone using expired
    where tombstone.brand_id=expired.brand_id and tombstone.customer_digest=expired.customer_digest;
  get diagnostics expired_sessions = row_count;
  return removed+expired_sessions;
end;
$$;

alter function public.erase_customer_support_records(text,text,boolean) rename to erase_customer_support_before_widget_replays;
revoke all on function public.erase_customer_support_before_widget_replays(text,text,boolean)
  from public,anon,authenticated,service_role;
create function public.erase_customer_support_records(p_brand_id text,p_customer_id text,p_maintenance_confirmed boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  counts jsonb;
  removed integer;
begin
  counts:=public.erase_customer_support_before_widget_replays(p_brand_id,p_customer_id,p_maintenance_confirmed);
  if p_customer_id ~ '^widget_[0-9a-f-]{36}$' and exists(select from public.brands where id=p_brand_id) then
    insert into teviq_billing_private.erased_widget_sessions(brand_id,customer_digest,expires_at)
    values(p_brand_id,sha256(convert_to(p_customer_id,'UTF8')),statement_timestamp()+interval '24 hours')
    on conflict (brand_id,customer_digest) do update set expires_at=excluded.expires_at;
  end if;
  delete from teviq_billing_private.widget_chat_operations where brand_id=p_brand_id and customer_id=p_customer_id;
  get diagnostics removed = row_count;
  return counts || jsonb_build_object('widget_chat_operations',removed);
end;
$$;

revoke all on function public.claim_widget_chat_operation(text,text,uuid,text,timestamptz),
  public.finish_widget_chat_operation(uuid,text,text,jsonb,integer),
  public.purge_expired_widget_chat_operations(),public.erase_customer_support_records(text,text,boolean)
  from public,anon,authenticated,service_role;
grant execute on function public.claim_widget_chat_operation(text,text,uuid,text,timestamptz),
  public.finish_widget_chat_operation(uuid,text,text,jsonb,integer),
  public.purge_expired_widget_chat_operations(),public.erase_customer_support_records(text,text,boolean)
  to service_role;
