-- Keep the exact operator and workspace grant that authorized a saved retry.
-- Revoked or removed grants must not become valid through a replacement grant.
alter table public.channel_message_inbox
  add column platform_retry_scope_id uuid,
  add column platform_retry_actor_id text,
  add constraint channel_platform_retry_authority_pair check (
    (platform_retry_scope_id is null) = (platform_retry_actor_id is null)
    and (platform_retry_actor_id is null or btrim(platform_retry_actor_id) <> '')
  );

create or replace function public.retry_platform_workspace_reply(
  p_actor text, p_brand_id text, p_event_id bigint, p_reason text
)
returns text language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  event public.channel_message_inbox%rowtype;
  checked_at timestamptz;
begin
  perform 1 from public.platform_team_members
    where user_id = p_actor and role = 'platform_owner' and status = 'active'
      and verified_at <= statement_timestamp()
    for share;
  if not found then return 'denied'; end if;

  select * into scope from public.platform_team_workspace_scopes
    where user_id = p_actor and brand_id = p_brand_id and revoked_at is null
      and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
    order by expires_at desc, id limit 1 for share;
  if not found then return 'denied'; end if;

  perform 1 from public.brands where id = p_brand_id and is_active for share;
  if not found then return 'denied'; end if;

  select * into event from public.channel_message_inbox
    where id = p_event_id and brand_id = p_brand_id for update;
  checked_at := clock_timestamp();
  if scope.expires_at <= checked_at then return 'denied'; end if;
  if event.id is null or event.status <> 'needs_review' or nullif(btrim(event.reply),'') is null
    or event.provider_message_id is not null or event.event_at <= checked_at - interval '23 hours'
    or exists (
      select 1 from public.channel_message_reviews
      where event_id = p_event_id and brand_id = p_brand_id and action = 'retry_reply'
    )
  then return 'state_changed'; end if;

  if not public.review_channel_message(p_event_id, p_brand_id, p_actor, 'retry_reply', p_reason)
  then return 'state_changed'; end if;

  update public.channel_message_inbox
  set platform_retry_scope_id = scope.id, platform_retry_actor_id = p_actor
  where id = event.id;

  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, 'platform_owner', p_brand_id, scope.id, 'workspace.delivery.retry', checked_at);
  return 'queued';
end;
$$;

revoke all on function public.retry_platform_workspace_reply(text, text, bigint, text)
  from public, anon, authenticated, service_role;
grant execute on function public.retry_platform_workspace_reply(text, text, bigint, text)
  to service_role;

alter function public.authorize_funded_channel_send(bigint,uuid)
  rename to authorize_funded_channel_send_unscoped;
revoke all on function public.authorize_funded_channel_send_unscoped(bigint,uuid)
  from public, anon, authenticated, service_role;

create function public.authorize_platform_retry_send(
  p_id bigint, p_worker_id uuid, p_funded boolean, p_platform_enabled boolean
) returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  queued public.channel_message_inbox%rowtype;
  event public.channel_message_inbox%rowtype;
  scope_end timestamptz;
  send_before timestamptz;
  checked_at timestamptz;
begin
  select * into queued from public.channel_message_inbox
  where id=p_id and worker_id=p_worker_id and status='ready';
  if not found then return null; end if;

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

-- Keep the funded-only worker entry point compatible during staged rollout.
create function public.authorize_funded_channel_send(p_id bigint, p_worker_id uuid)
returns timestamptz language sql security definer set search_path = '' as $$
  select public.authorize_platform_retry_send(p_id,p_worker_id,true,true);
$$;

revoke all on function public.authorize_platform_retry_send(bigint,uuid,boolean,boolean)
  from public, anon, authenticated, service_role;
revoke all on function public.authorize_funded_channel_send(bigint,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.authorize_platform_retry_send(bigint,uuid,boolean,boolean) to service_role;
grant execute on function public.authorize_funded_channel_send(bigint,uuid) to service_role;
