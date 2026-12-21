-- Serialize legacy delivery with enrollment before acquiring any inbox lock.
-- The existing scope helper locks the row and fences both enabled and paused assignments.
do $delivery_fence$
begin

create or replace function public.transition_channel_message(
  p_id bigint, p_worker_id uuid, p_action text,
  p_reply text default null, p_provider_message_id text default null,
  p_error_code text default null
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  delivery_brand text;
begin
  -- Receipt confirmation and review remain available for work already in flight.
  if p_action in ('ready','sending') then
    perform pg_advisory_xact_lock(71224701);
    select brand_id into delivery_brand from public.channel_message_inbox
    where id=p_id and worker_id=p_worker_id;
    if not found or teviq_billing_private.legacy_ai_new_usage_is_fenced(delivery_brand)
    then return false; end if;
  end if;

  update public.channel_message_inbox set
    status = case p_action when 'ready' then 'ready' when 'sending' then 'sending'
                          when 'sent' then 'sent' else 'needs_review' end,
    reply = case when p_action = 'ready' then p_reply else reply end,
    provider_message_id = coalesce(p_provider_message_id, provider_message_id),
    error_code = p_error_code,
    lease_until = now() + interval '5 minutes', updated_at = now()
  where id = p_id and worker_id = p_worker_id and lease_until > now()
    and (p_action not in ('ready','sending') or (regional_reservation_id is null and brand_id = delivery_brand))
    and ((p_action = 'ready' and status = 'processing' and length(p_reply) > 0)
      or (p_action = 'sending' and status = 'ready')
      or (p_action = 'sent' and status = 'sending' and p_provider_message_id ~ '[^[:space:]]')
      or (p_action = 'needs_review' and status in ('processing', 'ready', 'sending')));
  return found;
end $$;

create or replace function public.authorize_platform_retry_send(
  p_id bigint, p_worker_id uuid, p_funded boolean, p_platform_enabled boolean
) returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  queued public.channel_message_inbox%rowtype;
  event public.channel_message_inbox%rowtype;
  scope_end timestamptz;
  send_before timestamptz;
  checked_at timestamptz;
begin
  perform pg_advisory_xact_lock(71224701);
  select * into queued from public.channel_message_inbox
  where id=p_id and worker_id=p_worker_id and status='ready';
  if not found or teviq_billing_private.legacy_ai_new_usage_is_fenced(queued.brand_id)
  then return null; end if;

  if p_platform_enabled and queued.platform_retry_scope_id is not null then
    -- Match retry queueing's member, scope, brand and event lock order.
    perform 1 from public.platform_team_members
    where user_id=queued.platform_retry_actor_id and role='platform_owner'
      and status='active' and verified_at <= statement_timestamp()
    for share;
    if found then
      select scope.expires_at into scope_end from public.platform_team_workspace_scopes scope
      where scope.id=queued.platform_retry_scope_id and scope.user_id=queued.platform_retry_actor_id
        and scope.brand_id=queued.brand_id and scope.revoked_at is null
        and scope.granted_at <= statement_timestamp() and scope.expires_at > statement_timestamp()
      for share;
    end if;
    if scope_end is not null then
      perform 1 from public.brands where id=queued.brand_id and is_active for share;
      if not found then scope_end := null; end if;
    end if;
  end if;

  select * into event from public.channel_message_inbox
  where id=p_id and worker_id=p_worker_id and status='ready'
  for update;
  if not found or event.platform_retry_scope_id is distinct from queued.platform_retry_scope_id
    or event.platform_retry_actor_id is distinct from queued.platform_retry_actor_id
    or event.brand_id is distinct from queued.brand_id
  then return null; end if;

  checked_at := clock_timestamp();
  if event.lease_until is null or event.lease_until <= checked_at then return null; end if;
  if event.platform_retry_scope_id is not null then
    if scope_end is null or scope_end <= checked_at then
      perform public.transition_channel_message(p_id,p_worker_id,'needs_review',null,null,'platform_retry_access_denied');
      return null;
    end if;
    if event.provider_message_id is not null then
      perform public.transition_channel_message(p_id,p_worker_id,'needs_review',null,null,'provider_already_accepted');
      return null;
    end if;
  end if;

  if p_funded then
    send_before := public.authorize_funded_channel_send_unscoped(p_id,p_worker_id);
  elsif event.platform_retry_scope_id is not null then
    if event.event_at > checked_at + interval '1 minute' or event.event_at + interval '23 hours' <= checked_at then
      perform public.transition_channel_message(p_id,p_worker_id,'needs_review',null,null,'reply_window_requires_review');
      return null;
    end if;
    if exists (
      select from public.conversation_handoffs handoff
      where handoff.brand_id=event.brand_id and handoff.channel=event.channel
        and handoff.customer_id=event.customer_id and handoff.paused
    ) then
      perform public.transition_channel_message(p_id,p_worker_id,'needs_review',null,null,'human_takeover');
      return null;
    end if;
    if public.transition_channel_message(p_id,p_worker_id,'sending') then
      send_before := least(event.event_at+interval '23 hours',event.lease_until);
    end if;
  end if;

  if send_before is null then return null; end if;
  if scope_end <= clock_timestamp() then
    perform public.transition_channel_message(p_id,p_worker_id,'needs_review',null,null,'platform_retry_access_denied');
    return null;
  end if;
  return least(send_before,scope_end);
end;
$$;

end;
$delivery_fence$;
