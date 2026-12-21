-- Change the locked inbox tuple when regional admission takes ownership.
-- A legacy transition waiting on that tuple must recheck the seal marker.
alter table public.channel_message_inbox add column regional_reservation_id uuid;

create function teviq_billing_private.stamp_regional_meta_inbox_reservation()
returns trigger language plpgsql volatile set search_path='' as $$
begin
  update public.channel_message_inbox
    set regional_reservation_id=new.reservation_id
    where id=new.inbox_id and brand_id=new.brand_id and channel=new.channel
      and reply_operation_id=new.reply_operation_id and regional_reservation_id is null;
  return new;
end;
$$;

create trigger stamp_regional_meta_inbox_reservation
after insert on teviq_billing_private.regional_funded_admissions
for each row execute function teviq_billing_private.stamp_regional_meta_inbox_reservation();

-- Retain the marker when a support action changes unrelated inbox fields.
create function teviq_billing_private.guard_regional_meta_inbox_reservation()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.regional_reservation_id is not null
    or new.regional_reservation_id is null
    or not exists (
      select from teviq_billing_private.regional_funded_admissions admission
      where admission.reservation_id=new.regional_reservation_id and admission.inbox_id=new.id
        and (admission.brand_id,admission.channel,admission.reply_operation_id)=
            (new.brand_id,new.channel,new.reply_operation_id)
    )
  then raise exception 'invalid regional inbox reservation change'; end if;
  return new;
end;
$$;

create trigger guard_regional_meta_inbox_reservation
before update of regional_reservation_id on public.channel_message_inbox
for each row when (old.regional_reservation_id is distinct from new.regional_reservation_id)
execute function teviq_billing_private.guard_regional_meta_inbox_reservation();

update public.channel_message_inbox inbox set regional_reservation_id=admission.reservation_id
from teviq_billing_private.regional_funded_admissions admission
where (inbox.id,inbox.brand_id,inbox.channel,inbox.reply_operation_id)=
      (admission.inbox_id,admission.brand_id,admission.channel,admission.reply_operation_id);

revoke all on function teviq_billing_private.stamp_regional_meta_inbox_reservation(),
  teviq_billing_private.guard_regional_meta_inbox_reservation()
from public,anon,authenticated,service_role;

-- Reply evidence belongs to the inbox retention lifecycle, separate from the
-- enduring usage and provider financial identity.
create table teviq_billing_private.regional_meta_reply_proofs (
  reservation_id uuid primary key references teviq_billing_private.regional_groq_receipts(reservation_id),
  inbox_id bigint not null unique references public.channel_message_inbox(id) on delete cascade,
  dispatch_id uuid not null,
  reply_sha256 bytea not null check (octet_length(reply_sha256)=32),
  bound_at timestamptz not null default clock_timestamp() check (isfinite(bound_at)),
  published_at timestamptz check (isfinite(published_at) and published_at>=bound_at),
  send_claimed_at timestamptz check (isfinite(send_claimed_at) and send_claimed_at>=published_at),
  send_worker_id uuid,
  foreign key (reservation_id,dispatch_id)
    references teviq_billing_private.regional_groq_dispatches(reservation_id,dispatch_id),
  check ((send_claimed_at is null and send_worker_id is null)
    or (send_claimed_at is not null and send_worker_id is not null and published_at is not null))
);
alter table teviq_billing_private.regional_meta_reply_proofs enable row level security;
revoke all on table teviq_billing_private.regional_meta_reply_proofs from public,anon,authenticated,service_role;

-- Only an initial exact healthy receipt can bind the worker's reply bytes.
-- A numeric-only receipt remains valid for billing but cannot be retrofitted.
create function teviq_billing_private.record_regional_groq_meta_reply_receipt(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns text language plpgsql volatile set search_path='' as $$
declare
  event_id bigint;
  digest bytea;
  prior_digest bytea;
  outcome text;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'dispatch_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand for update;
  if not found then return 'dispatch_unavailable'; end if;

  select inbox.id into event_id
    from teviq_billing_private.regional_funded_admissions admission
    join public.channel_message_inbox inbox on inbox.id=admission.inbox_id
      and inbox.regional_reservation_id=admission.reservation_id
      and (inbox.brand_id,inbox.channel,inbox.reply_operation_id)=
          (admission.brand_id,admission.channel,admission.reply_operation_id)
    where admission.reservation_id=p_reservation and admission.brand_id=p_brand
    for key share of inbox;

  outcome := teviq_billing_private.record_regional_groq_receipt(p_brand,p_reservation,p_worker,p_dispatch,p_request,
    p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  if outcome not in ('recorded','already_recorded') then return outcome; end if;
  if event_id is null or p_reply is null or p_reply !~ '[^[:space:]]' then return 'reply_proof_unavailable'; end if;
  digest := sha256(convert_to(p_reply,'UTF8'));

  if outcome='recorded' then
    insert into teviq_billing_private.regional_meta_reply_proofs(reservation_id,inbox_id,dispatch_id,reply_sha256)
    values (p_reservation,event_id,p_dispatch,digest);
    return 'recorded';
  end if;
  select reply_sha256 into prior_digest from teviq_billing_private.regional_meta_reply_proofs
    where reservation_id=p_reservation and inbox_id=event_id and dispatch_id=p_dispatch;
  if not found then return 'reply_proof_unavailable'; end if;
  return case when prior_digest=digest then 'already_recorded' else 'reply_conflict' end;
end;
$$;

-- Admission and delivery use the same current connection and handoff locks.
create function teviq_billing_private.lock_regional_meta_execution_phase(
  p_brand text, p_channel text, p_event bigint, p_worker uuid, p_operation uuid, p_status text
) returns jsonb language plpgsql volatile set search_path = ''
as $$
declare
  inbox public.channel_message_inbox%rowtype;
  connection_ends_at timestamptz;
  paused boolean;
  observed_at timestamptz;
  execution_before timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_brand = 'teviq'
    or p_channel is null or p_channel not in ('whatsapp','instagram')
    or p_worker is null or p_operation is null
    or p_status is null or p_status not in ('processing','ready')
  then return null; end if;

  -- Workspace channel connect/disconnect and scoped handoff writers take the
  -- workspace lock first. The lock also fences a new handoff's brand FK.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return null; end if;

  select * into inbox from public.channel_message_inbox
    where id=p_event and brand_id=p_brand and channel=p_channel and worker_id=p_worker
      and reply_operation_id=p_operation and status=p_status
      and ((p_status='processing' and reply is null)
        or (p_status='ready' and length(reply)>0 and provider_message_id is null))
    for update;
  if not found or inbox.lease_until is null or not isfinite(inbox.lease_until) or not isfinite(inbox.event_at)
  then return null; end if;

  -- Lock the exact current account row even for an update that doesn't use
  -- the workspace lock. Keep provider identifiers and credentials internal.
  if p_channel='whatsapp' then
    perform 1 from public.whatsapp_connections
      where phone_number_id=inbox.account_id and brand_id=p_brand and is_active
        and coalesce(nullif(btrim(access_token_encrypted),''),nullif(btrim(access_token),'')) is not null
      for share;
  else
    select token_expires_at into connection_ends_at from public.instagram_connections
      where instagram_user_id=inbox.account_id and brand_id=p_brand and status='active'
        and nullif(btrim(access_token_encrypted),'') is not null for share;
  end if;
  if not found then return null; end if;

  -- The legacy handoff RPC can already hold the row before its audit insert
  -- needs the workspace FK. Decline on contention instead of reversing that
  -- lock order. A team-scoped handoff writer takes the workspace lock first.
  begin
    select handoff.paused into paused from public.conversation_handoffs handoff
      where handoff.brand_id=p_brand and handoff.channel=p_channel and handoff.customer_id=inbox.customer_id
      for share nowait;
  exception when lock_not_available then return null;
  end;
  if paused then return null; end if;

  observed_at := clock_timestamp();
  execution_before := least(inbox.lease_until,inbox.event_at+interval '23 hours',connection_ends_at);
  if execution_before<=observed_at or inbox.event_at>observed_at+interval '1 minute'
  then return null; end if;

  return jsonb_build_object(
    'channel',p_channel,'inboxId',inbox.id,'replyOperationId',inbox.reply_operation_id,
    'executionBefore',execution_before
  );
end;
$$;

create or replace function teviq_billing_private.resolve_regional_meta_execution_evidence(
  p_brand text,p_channel text,p_event bigint,p_worker uuid,p_operation uuid
) returns jsonb language sql volatile set search_path='' as $$
  select teviq_billing_private.lock_regional_meta_execution_phase(
    p_brand,p_channel,p_event,p_worker,p_operation,'processing'
  )
$$;

-- Read the mode's exact terminal proof by taking its replay-only path after
-- locking a completed usage event. A delivery check never settles new usage.
create function teviq_billing_private.lock_settled_regional_meta_reply(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_status text
) returns timestamptz language plpgsql volatile set search_path='' as $$
declare
  admission teviq_billing_private.regional_funded_admissions%rowtype;
  proof teviq_billing_private.regional_meta_reply_proofs%rowtype;
  event public.channel_message_inbox%rowtype;
  billing jsonb;
  execution jsonb;
  terminal text;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_status is null
    or p_status not in ('processing','ready') or p_worker is null then return null; end if;

  perform pg_advisory_xact_lock(71224701);
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return null; end if;
  select * into admission from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_reservation and brand_id=p_brand for share;
  if not found then return null; end if;

  if admission.funding_mode='prepaid_grace' then
    billing := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,admission.currency,admission.channel);
    if billing->>'signedRenewalDigest' is distinct from admission.signed_renewal_digest then return null; end if;
  elsif admission.funding_mode='paid_included' then
    billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(
      p_brand,admission.currency,admission.channel
    );
  else
    return null;
  end if;
  if billing is null or (billing->>'contractRequestId',billing->>'paidCyclePaymentId')
    is distinct from (admission.contract_request_id::text,admission.paid_cycle_payment_id)
  then return null; end if;

  select * into event from public.channel_message_inbox
    where id=admission.inbox_id and brand_id=p_brand and channel=admission.channel
      and reply_operation_id=admission.reply_operation_id and worker_id=p_worker and status=p_status
      and regional_reservation_id=p_reservation
      and platform_retry_scope_id is null and provider_message_id is null for update;
  if not found then return null; end if;
  execution := teviq_billing_private.lock_regional_meta_execution_phase(
    p_brand,admission.channel,event.id,p_worker,admission.reply_operation_id,p_status
  );
  if execution is null then return null; end if;

  select * into proof from teviq_billing_private.regional_meta_reply_proofs
    where reservation_id=p_reservation and inbox_id=event.id and dispatch_id=p_dispatch for update;
  if not found or proof.send_claimed_at is not null then return null; end if;
  if p_status='processing' then
    if proof.published_at is not null or not exists (
      select from teviq_billing_private.regional_groq_dispatches
      where reservation_id=p_reservation and dispatch_id=p_dispatch and worker_id=p_worker
    ) then return null; end if;
  elsif proof.published_at is null or proof.reply_sha256 is distinct from sha256(convert_to(event.reply,'UTF8')) then
    return null;
  end if;

  perform 1 from public.ai_usage_events where id=p_reservation and brand_id=p_brand
    and status='completed' and completed_at is not null for update;
  if not found then return null; end if;

  if admission.funding_mode='prepaid_grace' then
    terminal := teviq_billing_private.settle_regional_groq_usage(p_brand,p_reservation,p_dispatch);
  else
    -- The paid settlement routine can write a missing terminal row only for
    -- reserved or unknown usage. Completed usage requires its exact proof.
    terminal := teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_reservation,p_dispatch);
  end if;
  if terminal is distinct from 'already_settled' then return null; end if;
  return least((billing->>'evidenceBefore')::timestamptz,(execution->>'executionBefore')::timestamptz);
end;
$$;

create function teviq_billing_private.publish_regional_meta_reply(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_reply text
) returns text language plpgsql volatile set search_path='' as $$
declare
  send_before timestamptz;
  observed_at timestamptz;
  event_id bigint;
begin
  if p_reply is null or p_reply !~ '[^[:space:]]' then return 'publication_unavailable'; end if;
  send_before := teviq_billing_private.lock_settled_regional_meta_reply(
    p_brand,p_reservation,p_worker,p_dispatch,'processing'
  );
  if send_before is null then return 'publication_unavailable'; end if;
  observed_at := clock_timestamp();
  if observed_at>=send_before then return 'publication_unavailable'; end if;

  update teviq_billing_private.regional_meta_reply_proofs set published_at=observed_at
    where reservation_id=p_reservation and reply_sha256=sha256(convert_to(p_reply,'UTF8')) returning inbox_id into event_id;
  if not found then return 'reply_conflict'; end if;
  update public.channel_message_inbox
    set status='ready',reply=p_reply,error_code=null,updated_at=observed_at where id=event_id;
  return 'published';
end;
$$;

create function teviq_billing_private.claim_regional_meta_reply_send(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  send_before timestamptz;
  observed_at timestamptz;
  event_id bigint;
  saved_reply text;
begin
  send_before := teviq_billing_private.lock_settled_regional_meta_reply(
    p_brand,p_reservation,p_worker,p_dispatch,'ready'
  );
  if send_before is null then return jsonb_build_object('status','send_unavailable'); end if;
  observed_at := clock_timestamp();
  if observed_at>=send_before then return jsonb_build_object('status','send_unavailable'); end if;

  update teviq_billing_private.regional_meta_reply_proofs
    set send_claimed_at=observed_at,send_worker_id=p_worker
    where reservation_id=p_reservation returning inbox_id into event_id;
  update public.channel_message_inbox
    set status='sending',error_code=null,lease_until=observed_at+interval '5 minutes',updated_at=observed_at
    where id=event_id returning reply into saved_reply;
  return jsonb_build_object('status','claimed','reply',saved_reply,'sendBefore',send_before);
end;
$$;

revoke all on function teviq_billing_private.record_regional_groq_meta_reply_receipt(
    text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  teviq_billing_private.lock_regional_meta_execution_phase(text,text,bigint,uuid,uuid,text),
  teviq_billing_private.lock_settled_regional_meta_reply(text,uuid,uuid,uuid,text),
  teviq_billing_private.publish_regional_meta_reply(text,uuid,uuid,uuid,text),
  teviq_billing_private.claim_regional_meta_reply_send(text,uuid,uuid,uuid)
from public,anon,authenticated,service_role;

-- Keep established delivery policies on their original, nonregional inboxes.
create or replace function public.transition_channel_message(
  p_id bigint, p_worker_id uuid, p_action text,
  p_reply text default null, p_provider_message_id text default null,
  p_error_code text default null
) returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  update public.channel_message_inbox set
    status = case p_action when 'ready' then 'ready' when 'sending' then 'sending'
                          when 'sent' then 'sent' else 'needs_review' end,
    reply = case when p_action = 'ready' then p_reply else reply end,
    provider_message_id = coalesce(p_provider_message_id, provider_message_id),
    error_code = p_error_code,
    lease_until = now() + interval '5 minutes', updated_at = now()
  where id = p_id and worker_id = p_worker_id and lease_until > now()
    and (p_action not in ('ready','sending') or regional_reservation_id is null)
    and ((p_action = 'ready' and status = 'processing' and length(p_reply) > 0)
      or (p_action = 'sending' and status = 'ready')
      or (p_action = 'sent' and status = 'sending' and p_provider_message_id ~ '[^[:space:]]')
      or (p_action = 'needs_review' and status in ('processing', 'ready', 'sending')));
  return found;
end $$;

create or replace function public.authorize_funded_channel_send_unscoped(p_id bigint, p_worker_id uuid)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  event public.channel_message_inbox%rowtype;
  validated_at timestamptz;
  window_end timestamptz;
  billing_end timestamptz;
  send_before timestamptz;
  denial text;
begin
  select * into event from public.channel_message_inbox
  where id=p_id and worker_id=p_worker_id and status='ready' and length(reply)>0
    and regional_reservation_id is null
  for update;
  if not found or event.lease_until is null or event.lease_until <= clock_timestamp() then
    return null;
  end if;

  window_end := event.event_at + interval '23 hours';
  if exists (
    select from public.conversation_handoffs handoff
    where handoff.brand_id=event.brand_id and handoff.channel=event.channel
      and handoff.customer_id=event.customer_id and handoff.paused
  ) then
    denial := 'human_takeover';
  else
    billing_end := public.funded_reply_delivery_deadline(event.brand_id,event.channel);
    if billing_end is null then
      denial := 'channel_not_in_plan';
    end if;
  end if;

  validated_at := clock_timestamp();
  if event.lease_until <= validated_at then return null; end if;
  if denial is null then
    if event.event_at > validated_at + interval '1 minute' or window_end <= validated_at then
      denial := 'reply_window_requires_review';
    elsif billing_end <= validated_at then
      denial := 'channel_not_in_plan';
    end if;
  end if;

  if denial is not null then
    update public.channel_message_inbox
    set status='needs_review',error_code=denial,updated_at=validated_at
    where id=event.id;
    return null;
  end if;

  send_before := least(event.lease_until,window_end,billing_end);
  update public.channel_message_inbox
  set status='sending',error_code=null,lease_until=validated_at+interval '5 minutes',updated_at=validated_at
  where id=event.id;
  return send_before;
end;
$$;
