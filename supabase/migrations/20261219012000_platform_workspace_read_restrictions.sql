create table public.platform_workspace_read_restrictions (
  user_id text not null references public.platform_team_members(user_id) on delete cascade,
  brand_id text not null references public.brands(id) on delete cascade,
  permission text not null check (permission in ('inbox_review','onboarding','subscription_support')),
  primary key (user_id,brand_id,permission)
);
alter table public.platform_workspace_read_restrictions enable row level security;
revoke all on public.platform_workspace_read_restrictions from public, anon, authenticated, service_role;

alter table public.platform_team_workspace_access_audit
  add column permission text,
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support'))
      or (action not in ('workspace.permission.restricted','workspace.permission.restored') and permission is null)
    )
  );

create function public.set_platform_workspace_read_restriction(
  p_actor text,p_scope_id uuid,p_permission text,p_restricted boolean
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  member_role text;
begin
  if p_permission is null or p_permission not in ('inbox_review','onboarding','subscription_support')
    or p_restricted is null then return false; end if;

  select * into scope from public.platform_team_workspace_scopes where id=p_scope_id;
  if not found or scope.user_id=p_actor then return false; end if;

  perform 1 from public.platform_team_members where user_id in (p_actor,scope.user_id) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner' then return false; end if;
  member_role := public.platform_team_role(scope.user_id);
  if member_role is null or member_role='platform_owner' then return false; end if;
  if p_restricted and not (
    (p_permission='inbox_review' and member_role='technical_admin')
    or (p_permission in ('onboarding','subscription_support') and member_role in ('cofounder_admin','operations_manager'))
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

  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, actor_role, p_brand_id, scope.id, 'workspace.setup.read', checked_at);

  return setup_status;
end;
$$;

create or replace function public.list_platform_team_audit(
  p_actor text, p_before_at timestamptz, p_before_id uuid
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner'
      and (p_before_at is null) = (p_before_id is null) then coalesce((
    select jsonb_agg(entry.details || jsonb_build_object('eventId', entry.id, 'occurredAt', entry.event_at)
      order by entry.event_at desc, entry.id desc)
    from (
      (select id, occurred_at as event_at, jsonb_build_object(
         'action', 'platform.member.updated', 'actorId', actor_user_id, 'memberId', member_user_id,
         'previousRole', previous_role, 'newRole', new_role,
         'previousStatus', previous_status, 'newStatus', new_status
       ) as details
       from public.platform_team_member_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      union all
      (select id, accessed_at as event_at, jsonb_build_object(
         'action', action, 'actorId', actor_user_id, 'actorRole', actor_role,
         'brandId', brand_id, 'scopeId', scope_id
       ) || case when permission is null then '{}'::jsonb
         else jsonb_build_object('permission',permission) end as details
       from public.platform_team_workspace_access_audit
       where p_before_at is null or (accessed_at, id) < (p_before_at, p_before_id)
       order by accessed_at desc, id desc limit 50)
      union all
      (select id, occurred_at as event_at, jsonb_build_object(
        'action', action, 'actorId', actor_user_id, 'invitationId', invitation_id
       ) as details
       from public.platform_team_invitation_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      order by event_at desc, id desc limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;

create function public.list_platform_workspace_read_restrictions(p_actor text,p_scope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce((
    select jsonb_agg(permission order by permission)
    from public.platform_workspace_read_restrictions
    where user_id=scope.user_id and brand_id=scope.brand_id
  ),'[]'::jsonb)
  from public.platform_team_workspace_scopes scope
  where scope.id=p_scope_id and scope.revoked_at is null
    and scope.granted_at <= statement_timestamp() and scope.expires_at > statement_timestamp()
    and public.platform_team_role(p_actor)='platform_owner';
$$;
revoke all on function public.list_platform_workspace_read_restrictions(text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_platform_workspace_read_restrictions(text,uuid) to service_role;
