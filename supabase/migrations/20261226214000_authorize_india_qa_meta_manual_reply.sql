alter table public.workspace_manual_reply_reservations
  add column india_qa_provider_account_id text,
  add column india_qa_send_claimed_at timestamptz;

-- Validate the exact reviewed and currently paid scope, signed inbound
-- conversation, and current provider account before a human Meta reply.
create function teviq_billing_private.india_qa_meta_manual_reply_before(
  p_brand text,p_channel text,p_customer text,p_account text
) returns timestamptz language plpgsql volatile set search_path='' as $$
declare
  scope jsonb;
  paid jsonb;
  inbound_at timestamptz;
  connection_ends_at timestamptz;
  observed_at timestamptz;
  valid_before timestamptz;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_brand is distinct from 'teviq-billing-qa-7c1dd417ec11'
    or p_channel is null or p_channel not in ('whatsapp','instagram')
    or coalesce(length(btrim(p_customer)),0) not between 1 and 200
    or coalesce(length(btrim(p_account)),0) not between 1 and 200
  then return null; end if;

  perform pg_advisory_xact_lock(71224701);
  scope := teviq_billing_private.read_regional_meta_runtime_scope(p_brand);
  if scope->>'state' is distinct from 'enabled' or scope->>'currency' is distinct from 'INR'
    or scope->>'contractRequestId' is null then return null; end if;
  paid := teviq_billing_private.resolve_signed_regional_paid_included_allowance(p_brand,'INR',p_channel);
  if paid->>'contractRequestId' is distinct from scope->>'contractRequestId'
    or paid->>'evidenceBefore' is null then return null; end if;

  if p_channel='whatsapp' then
    perform 1 from public.whatsapp_connections
      where phone_number_id=p_account and brand_id=p_brand and is_active
        and nullif(btrim(access_token_encrypted),'') is not null for share;
  else
    select token_expires_at into connection_ends_at from public.instagram_connections
      where instagram_user_id=p_account and brand_id=p_brand and status='active'
        and nullif(btrim(access_token_encrypted),'') is not null for share;
    if connection_ends_at is null then return null; end if;
  end if;
  if not found then return null; end if;

  select event_at into inbound_at from public.channel_message_inbox
    where brand_id=p_brand and channel=p_channel and customer_id=p_customer and account_id=p_account
      and error_code is distinct from 'support_data_erased'
    order by event_at desc,id desc limit 1 for share;
  observed_at := clock_timestamp();
  valid_before := least(inbound_at+interval '23 hours',connection_ends_at,(paid->>'evidenceBefore')::timestamptz);
  if inbound_at is null or not isfinite(inbound_at) or inbound_at>observed_at or valid_before<=observed_at
  then return null; end if;
  return valid_before;
end;
$$;

create function public.claim_india_qa_meta_manual_reply(
  p_brand text,p_channel text,p_customer text,p_actor text,p_request uuid,p_content_hash text,
  p_account text,p_event bigint
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  claimed jsonb;
begin
  if teviq_billing_private.india_qa_meta_manual_reply_before(p_brand,p_channel,p_customer,p_account) is null
  then return null; end if;

  if p_event is null then
    claimed := public.claim_workspace_manual_reply(p_brand,p_channel,p_customer,p_request,p_actor,p_content_hash);
  else
    claimed := public.claim_workspace_delivery_review_reply(p_brand,p_channel,p_customer,p_actor,
      p_request,p_content_hash,p_event,p_account);
  end if;
  if claimed->>'status'='claimed' then
    update public.workspace_manual_reply_reservations set india_qa_provider_account_id=p_account
      where brand_id=p_brand and request_id=p_request;
  end if;
  return claimed;
end;
$$;

create function public.authorize_india_qa_meta_manual_reply_send(
  p_brand text,p_channel text,p_customer text,p_actor text,p_request uuid,p_content_hash text,p_account text
) returns timestamptz language plpgsql volatile security definer set search_path='' as $$
declare
  valid_before timestamptz;
  actor_role text;
  reservation public.workspace_manual_reply_reservations%rowtype;
  paused boolean;
  observed_at timestamptz;
begin
  valid_before := teviq_billing_private.india_qa_meta_manual_reply_before(p_brand,p_channel,p_customer,p_account);
  if valid_before is null then return null; end if;
  select * into reservation from public.workspace_manual_reply_reservations
    where brand_id=p_brand and request_id=p_request and channel=p_channel and customer_id=p_customer
      and actor_user_id=p_actor and content_hash=p_content_hash and india_qa_provider_account_id=p_account
      and state='dispatching' and india_qa_send_claimed_at is null for update;
  if not found then return null; end if;

  actor_role := public.workspace_team_role(p_actor,p_brand);
  if actor_role is null or (actor_role not in ('owner','admin','manager') and
    (reservation.review_event_id is not null or not public.workspace_team_agent_assigned(p_brand,p_channel,p_customer,p_actor)))
  then return null; end if;
  begin
    select handoff.paused into paused from public.conversation_handoffs handoff
      where brand_id=p_brand and channel=p_channel and customer_id=p_customer for share nowait;
  exception when lock_not_available then return null;
  end;
  if paused is distinct from true then return null; end if;
  if reservation.review_event_id is not null and not exists (select from public.channel_message_inbox
    where id=reservation.review_event_id and brand_id=p_brand and channel=p_channel and customer_id=p_customer
      and account_id=p_account and status='needs_review' for share) then return null; end if;

  observed_at := clock_timestamp();
  valid_before := least(valid_before,reservation.started_at+interval '2 minutes',observed_at+interval '5 seconds');
  if valid_before<=observed_at then return null; end if;
  update public.workspace_manual_reply_reservations set india_qa_send_claimed_at=observed_at
    where brand_id=p_brand and request_id=p_request;
  return valid_before;
end;
$$;

revoke all on function teviq_billing_private.india_qa_meta_manual_reply_before(text,text,text,text)
  from public,anon,authenticated,service_role;
revoke all on function public.claim_india_qa_meta_manual_reply(text,text,text,text,uuid,text,text,bigint),
  public.authorize_india_qa_meta_manual_reply_send(text,text,text,text,uuid,text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.claim_india_qa_meta_manual_reply(text,text,text,text,uuid,text,text,bigint),
  public.authorize_india_qa_meta_manual_reply_send(text,text,text,text,uuid,text,text) to service_role;
