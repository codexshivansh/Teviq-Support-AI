-- Private connection and claim evidence for future regional admission. It
-- grants no financial access, changes no lease and authorizes no dispatch.
create function teviq_billing_private.resolve_regional_meta_execution_evidence(
  p_brand text, p_channel text, p_event bigint, p_worker uuid, p_operation uuid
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
  then return null; end if;

  -- Workspace channel connect/disconnect and scoped handoff writers take the
  -- workspace lock first. The lock also fences a new handoff's brand FK.
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return null; end if;

  select * into inbox from public.channel_message_inbox
    where id=p_event and brand_id=p_brand and channel=p_channel and worker_id=p_worker
      and reply_operation_id=p_operation and status='processing' and reply is null for share;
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

revoke all on function teviq_billing_private.resolve_regional_meta_execution_evidence(text,text,bigint,uuid,uuid)
  from public,anon,authenticated,service_role;
