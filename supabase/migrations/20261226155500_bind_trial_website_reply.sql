-- The Website's trust boundary is unchanged. All five routing, receipt and
-- delivery entry points below remain private and require an existing v3
-- installation/session/operation verified by the approved issuer.
create table teviq_billing_private.regional_trial_website_reply_proofs (
  operation_id uuid primary key
    references teviq_billing_private.regional_website_widget_operations(operation_id) on delete cascade,
  reservation_id uuid unique not null references teviq_billing_private.regional_trial_holds(reservation_id),
  reply_sha256 bytea not null check (octet_length(reply_sha256)=32),
  published_at timestamptz check (isfinite(published_at)),
  check (operation_id=reservation_id)
);
alter table teviq_billing_private.regional_trial_website_reply_proofs enable row level security;
revoke all on teviq_billing_private.regional_trial_website_reply_proofs from public,anon,authenticated,service_role;

-- Preserve the existing paid and prepaid implementations and signatures.
alter function teviq_billing_private.begin_regional_website_funded_call(text,uuid,bytea,text,integer,integer)
  rename to begin_regional_website_paid_call;
alter function teviq_billing_private.finalize_regional_website_groq_reply(
  text,uuid,bytea,uuid,text,text,integer,integer,integer,integer,text,integer,text)
  rename to finalize_regional_website_paid_reply;
alter function teviq_billing_private.publish_regional_website_reply(text,uuid,bytea,uuid,text)
  rename to publish_regional_website_paid_reply;
alter function teviq_billing_private.read_regional_website_cached_reply(text,uuid,bytea)
  rename to read_regional_website_cached_paid_reply;

create function teviq_billing_private.begin_regional_website_funded_call(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_model text,
  p_reserved_tokens integer,p_global_daily_max integer
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  scope jsonb;
  outcome jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_operation is null
    or octet_length(p_session_fingerprint) is distinct from 32
  then return jsonb_build_object('status','routing_unavailable'); end if;
  perform pg_advisory_xact_lock(71224701);
  select * into trial from teviq_billing_private.regional_trials where brand_id=p_brand;
  if not found or (
    not exists (select from teviq_billing_private.regional_trial_holds where reservation_id=p_operation)
    and exists (select from teviq_billing_private.regional_paid_cycles where provider_subscription_id=trial.provider_subscription_id)
  ) then
    return teviq_billing_private.begin_regional_website_paid_call(
      p_brand,p_operation,p_session_fingerprint,p_model,p_reserved_tokens,p_global_daily_max
    );
  end if;

  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled'
    or (scope->>'brandId',scope->>'currency',scope->>'contractRequestId')
      is distinct from (p_brand,trial.currency,trial.contract_request_id::text)
    or teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,true) is null
  then return jsonb_build_object('status','routing_unavailable'); end if;
  outcome := public.claim_regional_trial_groq(
    p_brand,p_operation,p_operation,p_operation,null,p_session_fingerprint,'widget',p_model,
    p_reserved_tokens,p_global_daily_max
  );
  if outcome->>'status'='claimed' then return outcome||jsonb_build_object('reservationId',p_operation); end if;
  return outcome;
end;
$$;

-- A valid late response still has to settle the reserved provider cost.
-- Publication is bound only on the first recorded receipt to a presently
-- valid Website operation. An ambiguous response can never bind new text.
create function teviq_billing_private.finalize_regional_website_groq_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  body jsonb;
  execution jsonb;
  reply_digest bytea;
  stored_digest bytea;
  settlement text;
  reply_state text := 'reply_unavailable';
begin
  if current_setting('transaction_isolation')<>'read committed' or p_operation is null or p_dispatch is null
  then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;
  perform pg_advisory_xact_lock(71224701);
  if not exists (select from teviq_billing_private.regional_trial_holds where reservation_id=p_operation) then
    return teviq_billing_private.finalize_regional_website_paid_reply(
      p_brand,p_operation,p_session_fingerprint,p_dispatch,p_request,p_completion_id,
      p_http_status,p_prompt,p_completion,p_total,p_model,p_cached,p_reply
    );
  end if;
  perform 1 from public.brands where id=p_brand for update;
  if not found or not exists (
    select from teviq_billing_private.regional_trial_holds held
    join public.ai_usage_events event on event.id=held.reservation_id
    where held.reservation_id=p_operation and held.operation_id=p_operation and held.worker_id=p_operation
      and held.dispatch_id=p_dispatch and event.brand_id=p_brand and event.channel='widget'
  ) then return jsonb_build_object('receiptState','dispatch_unavailable'); end if;
  body := teviq_billing_private.build_regional_website_reply_body(p_reply);
  if body is not null then
    execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,false);
  end if;
  settlement := public.settle_regional_trial_groq(p_brand,p_operation,p_operation,p_dispatch,p_request,p_completion_id,
    p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  if settlement not in ('settled','already_settled') then return jsonb_build_object('receiptState',settlement); end if;
  if (execution->>'executionBefore')::timestamptz>clock_timestamp() then
    reply_digest := sha256(convert_to(body::text,'UTF8'));
    if settlement='settled' and exists (
      select from teviq_billing_private.widget_chat_operations operation
      where operation.id=p_operation and operation.brand_id=p_brand and operation.regional_session_version=3
        and operation.response is null and operation.response_status is null
    ) then
      insert into teviq_billing_private.regional_trial_website_reply_proofs(operation_id,reservation_id,reply_sha256)
      values (p_operation,p_operation,reply_digest);
      reply_state := 'bound';
    elsif settlement='already_settled' then
      select reply_sha256 into stored_digest from teviq_billing_private.regional_trial_website_reply_proofs
        where operation_id=p_operation;
      if found then reply_state := case when stored_digest=reply_digest then 'already_bound' else 'reply_conflict' end; end if;
    end if;
  end if;
  return jsonb_build_object(
    'receiptState',case when settlement='settled' then 'recorded' else 'already_recorded' end,
    'replyState',reply_state,'settlementState',settlement
  );
end;
$$;

create function teviq_billing_private.lock_settled_regional_trial_website_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid
) returns timestamptz language plpgsql volatile set search_path='' as $$
declare
  trial teviq_billing_private.regional_trials%rowtype;
  scope jsonb;
  execution jsonb;
  deadline timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_operation is null or octet_length(p_session_fingerprint) is distinct from 32
  then return null; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return null; end if;
  select * into trial from teviq_billing_private.regional_trials where brand_id=p_brand for share;
  if not found or trial.suspended_at is not null or clock_timestamp() not between trial.starts_at and trial.expires_at
    or public.resolve_reviewed_workspace_billing_market(p_brand,trial.owner_id) is null
    or (trial.source='mandate' and not exists (
      select from teviq_billing_private.regional_paid_mandates mandate
      join teviq_billing_private.regional_paid_mandate_reviews review on review.id=mandate.reviewed_setup_id
      where mandate.provider_subscription_id=trial.provider_subscription_id and review.id=trial.reviewed_setup_id
        and not mandate.review_required and mandate.revoked_at is null and review.withdrawn_at is null
    ))
    or exists (select from teviq_billing_private.regional_paid_cycles where provider_subscription_id=trial.provider_subscription_id)
  then return null; end if;
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled'
    or (scope->>'brandId',scope->>'currency',scope->>'contractRequestId')
       is distinct from (p_brand,trial.currency,trial.contract_request_id::text)
  then return null; end if;
  execution := teviq_billing_private.lock_regional_website_execution(p_brand,p_operation,p_session_fingerprint,false);
  if execution is null then return null; end if;
  perform 1 from teviq_billing_private.regional_trial_website_reply_proofs proof
    join teviq_billing_private.regional_trial_holds held on held.reservation_id=proof.reservation_id
    join public.ai_usage_events event on event.id=held.reservation_id
    where proof.operation_id=p_operation and held.trial_id=trial.id and held.settled_at is not null
      and (p_dispatch is null or held.dispatch_id=p_dispatch)
      and event.brand_id=p_brand and event.channel='widget' and event.status='completed'
      and event.total_tokens=held.actual_tokens for share of proof,held,event;
  if not found then return null; end if;
  deadline := least(trial.expires_at,(execution->>'executionBefore')::timestamptz);
  return case when clock_timestamp()<deadline then deadline end;
end;
$$;

create function teviq_billing_private.publish_regional_website_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea,p_dispatch uuid,p_reply text
) returns text language plpgsql volatile set search_path='' as $$
declare
  body jsonb;
  proof teviq_billing_private.regional_trial_website_reply_proofs%rowtype;
  operation teviq_billing_private.widget_chat_operations%rowtype;
  deadline timestamptz;
begin
  if not exists (select from teviq_billing_private.regional_trial_holds where reservation_id=p_operation) then
    return teviq_billing_private.publish_regional_website_paid_reply(
      p_brand,p_operation,p_session_fingerprint,p_dispatch,p_reply
    );
  end if;
  body := teviq_billing_private.build_regional_website_reply_body(p_reply);
  if body is null or p_dispatch is null then return 'publication_unavailable'; end if;
  deadline := teviq_billing_private.lock_settled_regional_trial_website_reply(p_brand,p_operation,p_session_fingerprint,p_dispatch);
  if deadline is null or clock_timestamp()>=deadline then return 'publication_unavailable'; end if;
  select * into strict proof from teviq_billing_private.regional_trial_website_reply_proofs where operation_id=p_operation;
  select * into strict operation from teviq_billing_private.widget_chat_operations where id=p_operation;
  if proof.reply_sha256 is distinct from sha256(convert_to(body::text,'UTF8')) then return 'reply_conflict'; end if;
  if proof.published_at is not null then
    return case when (operation.response_status,operation.response) is not distinct from (200,body)
      then 'already_published' else 'reply_conflict' end;
  end if;
  if operation.response is not null or operation.response_status is not null then return 'reply_conflict'; end if;
  update teviq_billing_private.widget_chat_operations set response=body,response_status=200 where id=p_operation;
  update teviq_billing_private.regional_trial_website_reply_proofs set published_at=clock_timestamp() where operation_id=p_operation;
  return 'published';
end;
$$;

create function teviq_billing_private.read_regional_website_cached_reply(
  p_brand text,p_operation uuid,p_session_fingerprint bytea
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  body jsonb;
  deadline timestamptz;
begin
  if not exists (select from teviq_billing_private.regional_trial_holds where reservation_id=p_operation) then
    return teviq_billing_private.read_regional_website_cached_paid_reply(p_brand,p_operation,p_session_fingerprint);
  end if;
  deadline := teviq_billing_private.lock_settled_regional_trial_website_reply(p_brand,p_operation,p_session_fingerprint,null);
  if deadline is null then return jsonb_build_object('state','unavailable'); end if;
  select operation.response into body from teviq_billing_private.widget_chat_operations operation
    join teviq_billing_private.regional_trial_website_reply_proofs proof on proof.operation_id=operation.id
    where operation.id=p_operation and operation.response_status=200 and proof.published_at is not null
      and operation.response=teviq_billing_private.build_regional_website_reply_body(operation.response->>'reply')
      and proof.reply_sha256=sha256(convert_to(operation.response::text,'UTF8'));
  if not found or clock_timestamp()>=deadline then return jsonb_build_object('state','unavailable'); end if;
  return jsonb_build_object('state','completed','status',200,'body',body,'deliverBefore',deadline);
end;
$$;
revoke all on function
  teviq_billing_private.begin_regional_website_funded_call(text,uuid,bytea,text,integer,integer),
  teviq_billing_private.finalize_regional_website_groq_reply(
    text,uuid,bytea,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  teviq_billing_private.lock_settled_regional_trial_website_reply(text,uuid,bytea,uuid),
  teviq_billing_private.publish_regional_website_reply(text,uuid,bytea,uuid,text),
  teviq_billing_private.read_regional_website_cached_reply(text,uuid,bytea)
from public,anon,authenticated,service_role;
