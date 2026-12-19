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

  insert into public.platform_team_workspace_access_audit
    (actor_user_id, actor_role, brand_id, scope_id, action, accessed_at)
  values (p_actor, actor_role, p_brand_id, scope.id, 'workspace.setup.read', checked_at);

  return setup_status;
end;
$$;

revoke all on function public.read_platform_workspace_setup_status(text,text)
  from public, anon, authenticated;
grant execute on function public.read_platform_workspace_setup_status(text,text) to service_role;
