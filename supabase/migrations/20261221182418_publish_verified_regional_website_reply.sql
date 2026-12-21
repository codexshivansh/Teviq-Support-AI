-- Reply evidence belongs to the erasable v3 operation. The provider receipt
-- and financial settlement retain the opaque reservation after erasure.
create table teviq_billing_private.regional_website_reply_proofs (
  operation_id uuid primary key
    references teviq_billing_private.regional_website_widget_operations(operation_id) on delete cascade,
  dispatch_id uuid not null,
  reply_sha256 bytea not null check (octet_length(reply_sha256)=32),
  bound_at timestamptz not null default clock_timestamp() check (isfinite(bound_at)),
  published_at timestamptz check (isfinite(published_at) and published_at>=bound_at),
  foreign key (operation_id,dispatch_id)
    references teviq_billing_private.regional_groq_dispatches(reservation_id,dispatch_id)
);
alter table teviq_billing_private.regional_website_reply_proofs enable row level security;
revoke all on table teviq_billing_private.regional_website_reply_proofs from public,anon,authenticated,service_role;

-- Construct a bounded plain-text response from trusted outbound reply bytes.
-- No caller metadata, token, HTTP status, or provider payload enters the cache.
create function teviq_billing_private.build_regional_website_reply_body(p_reply text)
returns jsonb language sql immutable set search_path='' as $$
  select case when p_reply ~ '[^[:space:]]' and octet_length(body::text)<=65536 then body end
  from (select jsonb_build_object('reply',p_reply,'source','groq') as body) reply
$$;

create function teviq_billing_private.settle_regional_website_groq_usage(p_brand text,p_operation uuid,p_dispatch uuid)
returns text language plpgsql volatile set search_path='' as $$
declare
  mode text;
begin
  select admission.funding_mode into mode
    from teviq_billing_private.regional_funded_admissions admission
    join teviq_billing_private.regional_groq_dispatches dispatch on dispatch.reservation_id=admission.reservation_id
    where admission.brand_id=p_brand and admission.channel='widget' and admission.inbox_id is null
      and admission.reservation_id=p_operation and admission.reply_operation_id=p_operation
      and dispatch.dispatch_id=p_dispatch and dispatch.worker_id=p_operation;

  return case mode
    when 'prepaid_grace' then teviq_billing_private.settle_regional_groq_usage(p_brand,p_operation,p_dispatch)
    when 'paid_included' then teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_operation,p_dispatch)
    when 'paid_included_prepaid' then teviq_billing_private.settle_regional_paid_split_usage(p_brand,p_operation,p_dispatch)
    else 'settlement_unavailable'
  end;
end;
$$;

-- The trusted transport sends exact provider evidence and its approved reply.
-- A late healthy receipt still settles after session expiry, revocation or
-- erasure. Historical numeric-only evidence cannot later bind reply bytes.
create function teviq_billing_private.finalize_regional_website_groq_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  execution jsonb;
  body jsonb;
  digest bytea;
  prior_digest bytea;
  receipt_state text;
  reply_state text := 'reply_unavailable';
  settlement_state text;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or p_operation is null or p_dispatch is null
  then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;

  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;
  perform 1 from teviq_billing_private.regional_funded_admissions admission
    join teviq_billing_private.regional_groq_dispatches dispatch on dispatch.reservation_id=admission.reservation_id
    where admission.reservation_id=p_operation and admission.reply_operation_id=p_operation
      and admission.brand_id=p_brand and admission.channel='widget' and admission.inbox_id is null
      and dispatch.dispatch_id=p_dispatch and dispatch.worker_id=p_operation;
  if not found then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;

  -- Lock the operation before the dispatch recorder's row lock. The expiry
  -- cleanup may delete the operation and its session/reply proofs in order.
  body := teviq_billing_private.build_regional_website_reply_body(p_reply);
  if body is not null and octet_length(p_session_fingerprint)=32 then
    execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,false);
  end if;

  receipt_state := teviq_billing_private.record_regional_groq_receipt(p_brand,p_operation,p_operation,p_dispatch,
    p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  if receipt_state not in ('recorded','already_recorded') then return jsonb_build_object('receiptState',receipt_state); end if;

  if (execution->>'executionBefore')::timestamptz>clock_timestamp() then
    digest := sha256(convert_to(body::text,'UTF8'));
    if receipt_state='recorded' and exists (
      select from teviq_billing_private.widget_chat_operations operation
      where operation.id=p_operation and operation.brand_id=p_brand and operation.regional_session_version=3
        and operation.response is null and operation.response_status is null
    ) then
      insert into teviq_billing_private.regional_website_reply_proofs(operation_id,dispatch_id,reply_sha256)
      values (p_operation,p_dispatch,digest);
      reply_state := 'bound';
    elsif receipt_state='already_recorded' then
      select reply_sha256 into prior_digest from teviq_billing_private.regional_website_reply_proofs
        where operation_id=p_operation and dispatch_id=p_dispatch;
      if found then
        reply_state := case when prior_digest=digest then 'already_bound' else 'reply_conflict' end;
      end if;
    end if;
  end if;

  settlement_state := teviq_billing_private.settle_regional_website_groq_usage(p_brand,p_operation,p_dispatch);
  return jsonb_build_object('receiptState',receipt_state,'replyState',reply_state,'settlementState',settlement_state);
end;
$$;

-- The completed-usage lock makes the settlement invocation a read-only
-- replay check. A reply read can never initiate settlement or provider work.
create function teviq_billing_private.lock_settled_regional_website_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid
) returns timestamptz language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  proof teviq_billing_private.regional_website_reply_proofs%rowtype;
  scope jsonb;
  billing jsonb;
  execution jsonb;
  execution_before_at timestamptz;
  billing_before_at timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_operation is null or octet_length(p_session_fingerprint) is distinct from 32
  then return null; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return null; end if;

  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_operation and brand_id=p_brand and channel='widget'
      and inbox_id is null and reply_operation_id=p_operation for share;
  if not found then return null; end if;
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled' or (scope->>'brandId',scope->>'contractRequestId',scope->>'currency')
    is distinct from (p_brand,admission.contract_request_id::text,admission.currency)
  then return null; end if;

  if admission.funding_mode='prepaid_grace' then
    billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,'widget');
    if billing->>'signedRenewalDigest' is distinct from admission.signed_renewal_digest then return null; end if;
  elsif admission.funding_mode in ('paid_included','paid_included_prepaid') then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,admission.currency,'widget');
  else
    return null;
  end if;
  if billing is null or (billing->>'contractRequestId',billing->>'paidCyclePaymentId')
    is distinct from (admission.contract_request_id::text,admission.paid_cycle_payment_id) then return null; end if;

  execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,false);
  execution_before_at := (execution->>'executionBefore')::timestamptz;
  billing_before_at := (billing->>'evidenceBefore')::timestamptz;
  if execution_before_at is null or billing_before_at is null then return null; end if;

  select * into proof from teviq_billing_private.regional_website_reply_proofs where operation_id=p_operation for share;
  if not found or (p_dispatch is not null and proof.dispatch_id<>p_dispatch) then return null; end if;

  perform 1 from public.ai_usage_events where id=p_operation and brand_id=p_brand
    and channel='widget' and status='completed' and completed_at is not null for update;
  if not found or teviq_billing_private.settle_regional_website_groq_usage(p_brand,p_operation,proof.dispatch_id)
    is distinct from 'already_settled' then return null; end if;

  return least(execution_before_at,billing_before_at);
end;
$$;

create function teviq_billing_private.publish_regional_website_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid,p_reply text
) returns text language plpgsql volatile set search_path='' as $$
declare
  body jsonb;
  operation teviq_billing_private.widget_chat_operations%rowtype;
  proof teviq_billing_private.regional_website_reply_proofs%rowtype;
  deliver_before_at timestamptz;
  observed_at timestamptz;
begin
  body := teviq_billing_private.build_regional_website_reply_body(p_reply);
  if body is null or p_dispatch is null then return 'publication_unavailable'; end if;
  deliver_before_at := teviq_billing_private.lock_settled_regional_website_reply(
    p_brand,p_operation,p_session_fingerprint,p_dispatch
  );
  if deliver_before_at is null then return 'publication_unavailable'; end if;

  select * into strict operation from teviq_billing_private.widget_chat_operations where id=p_operation;
  select * into strict proof from teviq_billing_private.regional_website_reply_proofs where operation_id=p_operation;
  observed_at := clock_timestamp();
  if observed_at>=deliver_before_at then return 'publication_unavailable'; end if;
  if proof.reply_sha256 is distinct from sha256(convert_to(body::text,'UTF8')) then return 'reply_conflict'; end if;
  if proof.published_at is not null then
    return case when (operation.response_status,operation.response) is not distinct from (200,body)
      then 'already_published' else 'reply_conflict' end;
  end if;
  if operation.response is not null or operation.response_status is not null then return 'reply_conflict'; end if;
  update teviq_billing_private.widget_chat_operations set response=body,response_status=200 where id=p_operation;
  update teviq_billing_private.regional_website_reply_proofs set published_at=observed_at where operation_id=p_operation;
  return 'published';
end;
$$;

create function teviq_billing_private.read_regional_website_cached_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  deliver_before_at timestamptz;
  body jsonb;
begin
  deliver_before_at := teviq_billing_private.lock_settled_regional_website_reply(
    p_brand,p_operation,p_session_fingerprint,null
  );
  if deliver_before_at is null then return jsonb_build_object('state','unavailable'); end if;
  select operation.response into body from teviq_billing_private.widget_chat_operations operation
    join teviq_billing_private.regional_website_reply_proofs proof on proof.operation_id=operation.id
    where operation.id=p_operation and operation.response_status=200 and proof.published_at is not null
      and operation.response=teviq_billing_private.build_regional_website_reply_body(operation.response->>'reply')
      and proof.reply_sha256=sha256(convert_to(operation.response::text,'UTF8'));
  if not found or clock_timestamp()>=deliver_before_at then return jsonb_build_object('state','unavailable'); end if;
  return jsonb_build_object('state','completed','status',200,'body',body,'deliverBefore',deliver_before_at);
end;
$$;

revoke all on function teviq_billing_private.build_regional_website_reply_body(text),
  teviq_billing_private.settle_regional_website_groq_usage(text,uuid,uuid),
  teviq_billing_private.finalize_regional_website_groq_reply(
    text,uuid,bytea,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  teviq_billing_private.lock_settled_regional_website_reply(text,uuid,bytea,uuid),
  teviq_billing_private.publish_regional_website_reply(text,uuid,bytea,uuid,text),
  teviq_billing_private.read_regional_website_cached_reply(text,uuid,bytea)
from public,anon,authenticated,service_role;
