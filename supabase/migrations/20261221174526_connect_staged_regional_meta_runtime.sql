-- The isolated runtime uses this narrow service surface. Enrollment is
-- private and installs empty. No method accepts a client currency or rail.
create function public.read_staged_regional_meta_route(p_brand text)
returns jsonb language sql stable security definer set search_path='' as $$
  select teviq_billing_private.read_regional_meta_runtime_scope(p_brand)
$$;

create function public.begin_staged_regional_meta_call(
  p_brand text,p_channel text,p_inbox bigint,p_worker uuid,p_operation uuid,
  p_model text,p_reserved_tokens integer,p_global_daily_max integer
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  scope jsonb;
  paid jsonb;
  grace jsonb;
  currency text;
  outcome text;
  claim jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_operation is null
    or p_channel is null or p_channel not in ('whatsapp','instagram')
  then return jsonb_build_object('status','routing_unavailable'); end if;
  perform pg_advisory_xact_lock(71224701);
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled' or scope->>'brandId' is distinct from p_brand
    or scope->>'currency' is null or scope->>'currency' not in ('INR','USD') or scope->>'contractRequestId' is null
  then return jsonb_build_object('status','routing_unavailable'); end if;
  currency := scope->>'currency';

  -- Replays recover the durable operation. They never resume an ambiguous
  -- first dispatch, including after a transition from paid to grace.
  if exists (select from teviq_billing_private.regional_funded_admissions
    where reservation_id=p_operation or inbox_id=p_inbox or reply_operation_id=p_operation)
  then return jsonb_build_object('status','recover_only'); end if;

  begin
    paid := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,currency,p_channel);
    grace := teviq_billing_private.resolve_signed_regional_ai_grace(p_brand,currency,p_channel);
    if paid->>'contractRequestId'=scope->>'contractRequestId' and grace is null then
      outcome := teviq_billing_private.admit_regional_meta_paid_included(p_operation,p_brand,currency,p_channel,
        p_model,p_reserved_tokens,p_global_daily_max,p_inbox,p_worker,p_operation);
    elsif grace->>'contractRequestId'=scope->>'contractRequestId' and paid is null then
      outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(p_operation,p_brand,currency,p_channel,
        p_model,p_reserved_tokens,p_global_daily_max,p_inbox,p_worker,p_operation);
    else
      return jsonb_build_object('status','routing_unavailable');
    end if;
    if outcome is distinct from 'reserved' then return jsonb_build_object('status',outcome); end if;
    claim := teviq_billing_private.claim_regional_groq_dispatch(p_brand,p_operation,p_worker);
    if claim->>'status' is distinct from 'claimed'
    then raise exception using errcode='TRQ01',message='regional dispatch refused'; end if;
  exception when sqlstate 'TRQ01' then
    return jsonb_build_object('status','dispatch_unavailable');
  end;
  return claim || jsonb_build_object('reservationId',p_operation);
end;
$$;

create function public.finalize_staged_regional_meta_call(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_request text,p_completion_id text,
  p_http_status integer,p_prompt integer,p_completion integer,p_total integer,p_model text,p_cached integer,p_reply text
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  funding_mode text;
  recorded text;
  settled text;
begin
  if current_setting('transaction_isolation')<>'read committed' then return 'settlement_unavailable'; end if;
  perform pg_advisory_xact_lock(71224701);
  select admission.funding_mode into funding_mode from teviq_billing_private.regional_funded_admissions admission
    where admission.reservation_id=p_reservation and admission.brand_id=p_brand;
  if not found or teviq_billing_private.read_regional_meta_runtime_scope(p_brand) is null
  then return 'settlement_unavailable'; end if;

  if p_reply is null then
    recorded := teviq_billing_private.record_regional_groq_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached);
  else
    recorded := teviq_billing_private.record_regional_groq_meta_reply_receipt(p_brand,p_reservation,p_worker,p_dispatch,
      p_request,p_completion_id,p_http_status,p_prompt,p_completion,p_total,p_model,p_cached,p_reply);
  end if;
  if recorded not in ('recorded','already_recorded','reply_proof_unavailable') then return recorded; end if;
  if funding_mode='paid_included' then
    settled := teviq_billing_private.settle_regional_paid_included_usage(p_brand,p_reservation,p_dispatch);
  elsif funding_mode='prepaid_grace' then
    settled := teviq_billing_private.settle_regional_groq_usage(p_brand,p_reservation,p_dispatch);
  else
    return 'settlement_unavailable';
  end if;
  return case when recorded='reply_proof_unavailable' then recorded else settled end;
end;
$$;

create function public.publish_staged_regional_meta_reply(
  p_brand text,p_reservation uuid,p_worker uuid,p_dispatch uuid,p_reply text
) returns text language plpgsql volatile security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.read_regional_meta_runtime_scope(p_brand)->>'state' is distinct from 'enabled'
  then return 'publication_unavailable'; end if;
  return teviq_billing_private.publish_regional_meta_reply(p_brand,p_reservation,p_worker,p_dispatch,p_reply);
end;
$$;

create function public.claim_staged_regional_meta_send(p_brand text,p_inbox bigint,p_worker uuid,p_operation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  proof teviq_billing_private.regional_meta_reply_proofs%rowtype;
begin
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.read_regional_meta_runtime_scope(p_brand)->>'state' is distinct from 'enabled'
  then return jsonb_build_object('status','send_unavailable'); end if;
  select saved.* into proof from teviq_billing_private.regional_meta_reply_proofs saved
    join public.channel_message_inbox inbox on inbox.id=saved.inbox_id
      and inbox.regional_reservation_id=saved.reservation_id
    where saved.inbox_id=p_inbox and inbox.brand_id=p_brand and inbox.worker_id=p_worker
      and inbox.reply_operation_id=p_operation;
  if not found then return jsonb_build_object('status','send_unavailable'); end if;
  return teviq_billing_private.claim_regional_meta_reply_send(p_brand,proof.reservation_id,p_worker,proof.dispatch_id);
end;
$$;

revoke all on function public.read_staged_regional_meta_route(text),
  public.begin_staged_regional_meta_call(text,text,bigint,uuid,uuid,text,integer,integer),
  public.finalize_staged_regional_meta_call(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  public.publish_staged_regional_meta_reply(text,uuid,uuid,uuid,text),
  public.claim_staged_regional_meta_send(text,bigint,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.read_staged_regional_meta_route(text),
  public.begin_staged_regional_meta_call(text,text,bigint,uuid,uuid,text,integer,integer),
  public.finalize_staged_regional_meta_call(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer,text),
  public.publish_staged_regional_meta_reply(text,uuid,uuid,uuid,text),
  public.claim_staged_regional_meta_send(text,bigint,uuid,uuid) to service_role;
