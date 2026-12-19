alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked',
      'workspace.setup.read','workspace.delivery.retry')
  );

create function public.retry_platform_workspace_reply(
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
