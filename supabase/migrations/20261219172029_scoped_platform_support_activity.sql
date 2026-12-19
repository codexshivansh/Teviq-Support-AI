alter table public.platform_workspace_read_restrictions
  drop constraint platform_workspace_read_restrictions_permission_check,
  add constraint platform_workspace_read_restrictions_permission_check
    check (permission in ('inbox_review','onboarding','subscription_support','support_activity'));

alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support','support_activity'))
      or (action not in ('workspace.permission.restricted','workspace.permission.restored') and permission is null)
    )
  );

create or replace function public.set_platform_workspace_read_restriction(
  p_actor text,p_scope_id uuid,p_permission text,p_restricted boolean
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  member_role text;
begin
  if p_permission is null or p_permission not in ('inbox_review','onboarding','subscription_support','support_activity')
    or p_restricted is null then return false; end if;

  select * into scope from public.platform_team_workspace_scopes where id=p_scope_id;
  if not found or scope.user_id=p_actor then return false; end if;

  perform 1 from public.platform_team_members where user_id in (p_actor,scope.user_id) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner' then return false; end if;
  member_role := public.platform_team_role(scope.user_id);
  if member_role is null or member_role='platform_owner' then return false; end if;
  if p_restricted and not (
    (p_permission='inbox_review' and member_role='technical_admin')
    or (p_permission in ('onboarding','subscription_support','support_activity') and member_role in ('cofounder_admin','operations_manager'))
  ) then return false; end if;

  select * into scope from public.platform_team_workspace_scopes
    where id=p_scope_id and revoked_at is null and granted_at <= statement_timestamp()
      and expires_at > clock_timestamp() for update;
  if not found or scope.expires_at <= clock_timestamp() then return false; end if;

  if p_restricted then
    insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
    values (scope.user_id,scope.brand_id,p_permission) on conflict do nothing;
  else
    delete from public.platform_workspace_read_restrictions
    where user_id=scope.user_id and brand_id=scope.brand_id and permission=p_permission;
  end if;
  if not found then return true; end if;

  insert into public.platform_team_workspace_access_audit
    (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at,permission)
  values (p_actor,'platform_owner',scope.brand_id,scope.id,
    case when p_restricted then 'workspace.permission.restricted' else 'workspace.permission.restored' end,
    clock_timestamp(),p_permission);
  return true;
end;
$$;
revoke all on function public.set_platform_workspace_read_restriction(text,uuid,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_platform_workspace_read_restriction(text,uuid,text,boolean)
  to service_role;

create or replace function public.list_platform_workspace_read_restrictions(p_actor text,p_scope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'restricted', coalesce((
      select jsonb_agg(permission order by permission)
      from public.platform_workspace_read_restrictions
      where user_id=scope.user_id and brand_id=scope.brand_id
    ),'[]'::jsonb),
    'eligible', case member.role
      when 'technical_admin' then '["inbox_review"]'::jsonb
      when 'cofounder_admin' then '["onboarding","subscription_support","support_activity"]'::jsonb
      when 'operations_manager' then '["onboarding","subscription_support","support_activity"]'::jsonb
      else '[]'::jsonb
    end
  )
  from public.platform_team_workspace_scopes scope
  cross join lateral (select public.platform_team_role(scope.user_id) as role) member
  where scope.id=p_scope_id and scope.revoked_at is null
    and scope.granted_at <= statement_timestamp() and scope.expires_at > statement_timestamp()
    and member.role is not null and member.role <> 'platform_owner'
    and public.platform_team_role(p_actor)='platform_owner';
$$;

create or replace function public.read_platform_workspace_setup_status(p_actor text, p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  scope public.platform_team_workspace_scopes%rowtype;
  workspace_name text;
  checked_at timestamptz;
  setup_status jsonb;
  restrictions text[];
begin
  select role into actor_role from public.platform_team_members
    where user_id = p_actor and status = 'active' and verified_at <= statement_timestamp()
    for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
    where user_id = p_actor and brand_id = p_brand_id and revoked_at is null
      and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
    order by expires_at desc, id limit 1 for share;
  if not found then return null; end if;

  select brand_name into workspace_name from public.brands
    where id = p_brand_id and is_active is true for share;
  if not found then return null; end if;
  checked_at := clock_timestamp();
  if scope.expires_at <= checked_at then return null; end if;

  select coalesce(array_agg(permission),'{}'::text[]) into restrictions
  from public.platform_workspace_read_restrictions where user_id=p_actor and brand_id=p_brand_id;

  select jsonb_build_object(
    'brandId', p_brand_id,
    'name', workspace_name,
    'scopeExpiresAt', scope.expires_at,
    'websiteInstallationConfirmed', exists (
      select from public.workspace_setup_progress where brand_id = p_brand_id and widget_installed_at is not null
    ),
    'whatsappConnected', exists (
      select from public.whatsapp_connections where brand_id = p_brand_id and is_active is true
    ),
    'instagramConnected', exists (
      select from public.instagram_connections where brand_id = p_brand_id and status = 'active'
    )
  ) into setup_status;

  if actor_role in ('platform_owner','technical_admin') then
    setup_status := setup_status || jsonb_build_object(
      'shopifyStatus', coalesce((
        select status from public.shopify_connections where brand_id = p_brand_id
      ), 'disconnected')
    );
  end if;

  if actor_role='platform_owner' or
    (actor_role='technical_admin' and not ('inbox_review'=any(restrictions))) then
    setup_status := setup_status || jsonb_build_object(
      'inboxReview', jsonb_build_object(
        'whatsapp', exists (
          select from public.channel_message_inbox
          where brand_id = p_brand_id and channel = 'whatsapp' and status = 'needs_review'
        ),
        'instagram', exists (
          select from public.channel_message_inbox
          where brand_id = p_brand_id and channel = 'instagram' and status = 'needs_review'
        )
      )
    );
  end if;

  if actor_role='platform_owner' or
    (actor_role in ('cofounder_admin','operations_manager') and not ('subscription_support'=any(restrictions))) then
    setup_status := setup_status || jsonb_build_object(
      'subscriptionSupport', coalesce((
        select case
          when subscription.review_required or subscription.renewal_charge_review_required
            or subscription.subscription_refund_review_required then 'review_required'
          when not exists (
            select from public.billing_subscription_payments payment
            where payment.subscription_id = subscription.id and payment.period_end = subscription.paid_until
          ) then 'awaiting_verified_paid_period'
          when subscription.paid_until > checked_at then 'current_verified_paid_period'
          else 'ended_verified_paid_period'
        end
        from public.billing_subscriptions subscription where subscription.brand_id = p_brand_id
      ), 'no_subscription')
    );
  end if;

  if actor_role='platform_owner' or
    (actor_role in ('cofounder_admin','operations_manager') and not ('onboarding'=any(restrictions))) then
    setup_status := setup_status || jsonb_build_object(
      'onboarding', jsonb_build_object(
        'playgroundConfirmed', coalesce((
          select playground_confirmed_at is not null
          from public.workspace_setup_progress where brand_id = p_brand_id
        ), false),
        'liveMessageConfirmed', coalesce((
          select live_message_confirmed_at is not null
          from public.workspace_setup_progress where brand_id = p_brand_id
        ), false)
      )
    );
  end if;

  if actor_role='platform_owner' or
    (actor_role in ('cofounder_admin','operations_manager') and not ('support_activity'=any(restrictions))) then
    setup_status := setup_status || jsonb_build_object(
      'supportActivity', (
        select jsonb_build_object(
          'conversations', count(distinct (channel,customer_id)) filter (where customer_id is not null),
          'humanReplies', count(*) filter (where source='human_agent'),
          'escalatedTurns', count(*) filter (where escalated is true)
        )
        from public.chat_logs
        where brand_id=p_brand_id and channel in ('widget','whatsapp','instagram')
          and created_at >= checked_at - interval '7 days' and created_at <= checked_at
      )
    );
  end if;

  if scope.expires_at <= clock_timestamp() then return null; end if;

  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, actor_role, p_brand_id, scope.id, 'workspace.setup.read', checked_at);

  return setup_status;
end;
$$;

revoke all on function public.read_platform_workspace_setup_status(text,text)
  from public, anon, authenticated;
grant execute on function public.read_platform_workspace_setup_status(text,text) to service_role;
