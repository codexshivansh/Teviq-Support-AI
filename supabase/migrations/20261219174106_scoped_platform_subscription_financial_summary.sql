alter table public.platform_workspace_read_restrictions
  drop constraint platform_workspace_read_restrictions_permission_check,
  add constraint platform_workspace_read_restrictions_permission_check
    check (permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance'));

alter table public.platform_team_workspace_access_audit
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.financial_summary.read','workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance'))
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
  if p_permission is null or p_permission not in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance')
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
    or (p_permission='subscription_finance' and member_role='cofounder_admin')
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
      when 'cofounder_admin' then '["onboarding","subscription_support","support_activity","subscription_finance"]'::jsonb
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

create index billing_subscription_payments_subscription_posted_idx
  on public.billing_subscription_payments (subscription_id, created_at);

-- Report exact postings from the existing INR subscription ledger for the
-- workspace grant. Each posting uses its own ledger date. Refunds on older
-- payments can therefore exceed newly posted charges in a given window.
create function public.read_platform_subscription_financial_summary(p_actor text, p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  scope public.platform_team_workspace_scopes%rowtype;
  observed_at timestamptz;
  starts_at timestamptz;
  charges bigint;
  refunds bigint;
begin
  select role into actor_role from public.platform_team_members
  where user_id=p_actor and status='active' and verified_at <= statement_timestamp()
    and role in ('platform_owner','cofounder_admin') for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
  where user_id=p_actor and brand_id=p_brand_id and revoked_at is null
    and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
  order by expires_at desc,id limit 1 for share;
  if not found then return null; end if;

  perform 1 from public.brands where id=p_brand_id and is_active is true for share;
  if not found or (actor_role='cofounder_admin' and exists (
    select from public.platform_workspace_read_restrictions
    where user_id=p_actor and brand_id=p_brand_id and permission='subscription_finance'
  )) then return null; end if;

  observed_at := clock_timestamp();
  if scope.expires_at <= observed_at then return null; end if;
  starts_at := observed_at - interval '720 hours';

  select
    coalesce((
      select sum(payment.amount_paise)
      from public.billing_subscriptions subscription
      join public.billing_subscription_payments payment on payment.subscription_id=subscription.id
      where subscription.brand_id=p_brand_id and subscription.currency='INR'
        and payment.created_at >= starts_at and payment.created_at <= observed_at
    ),0),
    coalesce((
      select sum(refund.amount_paise)
      from public.billing_subscriptions subscription
      join public.billing_subscription_payments payment on payment.subscription_id=subscription.id
      join public.billing_subscription_refund_events refund on refund.payment_id=payment.payment_id
      where subscription.brand_id=p_brand_id and subscription.currency='INR' and refund.currency='INR'
        and refund.recorded_at >= starts_at and refund.recorded_at <= observed_at
    ),0)
  into charges, refunds;

  if scope.expires_at <= clock_timestamp() then return null; end if;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
  values (p_actor,actor_role,p_brand_id,scope.id,'workspace.financial_summary.read',observed_at);

  return jsonb_build_object(
    'brandId',p_brand_id,
    'currency','INR',
    'chargesPaise',charges::text,
    'refundsPaise',refunds::text,
    'netPostedPaise',(charges-refunds)::text
  );
end;
$$;

revoke all on function public.read_platform_subscription_financial_summary(text,text)
  from public, anon, authenticated;
grant execute on function public.read_platform_subscription_financial_summary(text,text) to service_role;
