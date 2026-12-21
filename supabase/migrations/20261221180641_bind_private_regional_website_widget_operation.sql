-- Keep the same durable operation ID used for existing widget replay and
-- support erasure. A private v3 operation cannot enter the legacy writer.
alter table teviq_billing_private.widget_chat_operations
  add column regional_session_version smallint check (regional_session_version=3);

create table teviq_billing_private.regional_website_widget_operations (
  operation_id uuid primary key references teviq_billing_private.widget_chat_operations(id) on delete cascade,
  installation_id uuid not null,
  installation_revision integer not null,
  session_fingerprint bytea not null unique check (octet_length(session_fingerprint)=32),
  verified_at timestamptz not null check (isfinite(verified_at)),
  foreign key (installation_id,installation_revision)
    references teviq_billing_private.regional_website_installation_revisions(installation_id,revision)
);
create index regional_website_widget_operations_revision_idx
  on teviq_billing_private.regional_website_widget_operations(installation_id,installation_revision);
alter table teviq_billing_private.regional_website_widget_operations enable row level security;
revoke all on table teviq_billing_private.regional_website_widget_operations from public,anon,authenticated,service_role;

-- Consumed bootstrap rows retain only their issuer replay tombstone and dates.
-- The only remaining token fingerprint is owned by the erasable operation.
alter table teviq_billing_private.regional_website_bootstrap_proofs
  alter column session_fingerprint drop not null;
update teviq_billing_private.regional_website_bootstrap_proofs
  set session_fingerprint=null where consumed_at is not null;
alter table teviq_billing_private.regional_website_bootstrap_proofs
  add constraint regional_website_bootstrap_unconsumed_session_check
  check ((session_fingerprint is null)=(consumed_at is not null));

create or replace function teviq_billing_private.consume_regional_website_bootstrap(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_session_fingerprint bytea,p_proof_digest bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  reviewed_issuer text;
  proof teviq_billing_private.regional_website_bootstrap_proofs%rowtype;
  observed_at timestamptz;
begin
  if octet_length(p_session_fingerprint) is distinct from 32 or octet_length(p_proof_digest) is distinct from 32
  then return null; end if;
  reviewed_issuer := teviq_billing_private.lock_regional_website_installation(p_brand,p_installation,p_revision,p_origin);
  if reviewed_issuer is null then return null; end if;
  select * into proof from teviq_billing_private.regional_website_bootstrap_proofs
    where proof_digest=p_proof_digest and installation_id=p_installation and revision=p_revision
      and issuer_id=reviewed_issuer and session_fingerprint=p_session_fingerprint for update;
  if not found or proof.consumed_at is not null then return null; end if;
  observed_at := clock_timestamp();
  if observed_at>=proof.expires_at then return null; end if;

  update teviq_billing_private.regional_website_bootstrap_proofs set consumed_at=observed_at,session_fingerprint=null
    where proof_digest=p_proof_digest;
  return jsonb_build_object('brandId',p_brand,'installationId',p_installation,'revision',p_revision,
    'approvedOrigin',p_origin,'verifiedAt',observed_at);
end;
$$;

-- The private caller first verifies the signed v3 token and the request
-- fingerprint server-side. Exact replays recover only the existing operation.
-- A new request under this session needs separately reviewed authorization.
create function teviq_billing_private.bind_regional_website_widget_operation(
  p_brand text,p_installation uuid,p_revision integer,p_origin text,p_session_version integer,
  p_session_fingerprint bytea,p_customer text,p_expires_at timestamptz,p_request uuid,p_request_fingerprint text,
  p_bootstrap_proof_digest bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  existing teviq_billing_private.widget_chat_operations%rowtype;
  binding teviq_billing_private.regional_website_widget_operations%rowtype;
  evidence jsonb;
  observed_at timestamptz;
  new_operation_id uuid;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_session_version is distinct from 3
    or octet_length(p_session_fingerprint) is distinct from 32
    or p_customer is null or p_customer !~ '^widget_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or p_request is null or p_request_fingerprint is null or p_request_fingerprint !~ '^[0-9a-f]{64}$'
    or p_expires_at is null or not isfinite(p_expires_at)
  then return jsonb_build_object('state','unavailable'); end if;

  -- The existing support erasure takes this workspace lock before redacting
  -- data. Legacy requests take its shared lock before writing operations.
  perform 1 from public.brands where id=p_brand and is_active and id<>'teviq' for update;
  if not found or teviq_billing_private.lock_regional_website_installation(
    p_brand,p_installation,p_revision,p_origin) is null
  then return jsonb_build_object('state','unavailable'); end if;

  observed_at := clock_timestamp();
  if p_expires_at<=observed_at or p_expires_at>observed_at+interval '24 hours'
  then return jsonb_build_object('state','unavailable'); end if;
  if exists (select from teviq_billing_private.erased_widget_sessions
    where brand_id=p_brand and customer_digest=sha256(convert_to(p_customer,'UTF8')) and expires_at>observed_at)
  then return jsonb_build_object('state','erased'); end if;

  select * into existing from teviq_billing_private.widget_chat_operations
    where brand_id=p_brand and customer_id=p_customer and request_id=p_request for update;
  if found then
    if (existing.regional_session_version,existing.expires_at,existing.request_fingerprint)
      is distinct from (3,p_expires_at,p_request_fingerprint)
    then return jsonb_build_object('state','conflict'); end if;
    select * into binding from teviq_billing_private.regional_website_widget_operations
      where operation_id=existing.id for share;
    if not found or (binding.installation_id,binding.installation_revision,binding.session_fingerprint)
      is distinct from (p_installation,p_revision,p_session_fingerprint)
    then return jsonb_build_object('state','conflict'); end if;
    if p_bootstrap_proof_digest is not null or p_expires_at<=clock_timestamp()
    then return jsonb_build_object('state','unavailable'); end if;
    return jsonb_build_object('state','recover_only','id',existing.id);
  end if;

  if octet_length(p_bootstrap_proof_digest) is distinct from 32 or exists (
    select from teviq_billing_private.regional_website_widget_operations where session_fingerprint=p_session_fingerprint
  ) then return jsonb_build_object('state','unavailable'); end if;

  begin
    evidence := teviq_billing_private.consume_regional_website_bootstrap(
      p_brand,p_installation,p_revision,p_origin,p_session_fingerprint,p_bootstrap_proof_digest
    );
    if evidence is null then return jsonb_build_object('state','unavailable'); end if;
    observed_at := clock_timestamp();
    if p_expires_at<=observed_at then
      raise exception using errcode='RWO01',message='session_expired_before_binding';
    end if;
    insert into teviq_billing_private.widget_chat_operations(
      brand_id,customer_id,request_id,request_fingerprint,expires_at,regional_session_version
    ) values (p_brand,p_customer,p_request,p_request_fingerprint,p_expires_at,3) returning id into new_operation_id;
    insert into teviq_billing_private.regional_website_widget_operations(
      operation_id,installation_id,installation_revision,session_fingerprint,verified_at
    ) values (new_operation_id,p_installation,p_revision,p_session_fingerprint,(evidence->>'verifiedAt')::timestamptz);
    return jsonb_build_object('state','started','id',new_operation_id);
  exception when sqlstate 'RWO01' then
    return jsonb_build_object('state','unavailable');
  end;
end;
$$;

revoke all on function teviq_billing_private.bind_regional_website_widget_operation(
  text,uuid,integer,text,integer,bytea,text,timestamptz,uuid,text,bytea
) from public,anon,authenticated,service_role;

-- Preserve existing RPC behavior for legacy operations and deny v3 access.
create or replace function public.claim_widget_chat_operation(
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
  if operation.regional_session_version is not null then return jsonb_build_object('state','unavailable'); end if;
  if operation.request_fingerprint<>p_fingerprint or operation.expires_at<>p_expires_at then
    return jsonb_build_object('state','conflict');
  end if;
  if operation.response is null then return jsonb_build_object('state','processing'); end if;
  return jsonb_build_object('state','completed','status',operation.response_status,'body',operation.response);
end;
$$;

create or replace function public.finish_widget_chat_operation(
  p_id uuid,p_brand text,p_customer text,p_response jsonb,p_status integer
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_response is null or p_status is null then raise exception 'invalid_widget_response'; end if;
  update teviq_billing_private.widget_chat_operations set response=p_response,response_status=p_status
    where id=p_id and brand_id=p_brand and customer_id=p_customer and response is null
      and expires_at>statement_timestamp() and regional_session_version is null;
  return found;
end;
$$;
