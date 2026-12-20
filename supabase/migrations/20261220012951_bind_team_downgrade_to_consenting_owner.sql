-- Team retention and notices follow the current owner who authorized the checkout.
-- Billing continues to match the historical payer against the predecessor payment.

create or replace function public.set_workspace_team_downgrade_retention(
  p_brand_id text, p_actor text, p_replacement_id uuid, p_member_ids text[]
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  target public.billing_mandate_replacements%rowtype;
  capacity integer;
begin
  if p_member_ids is null or cardinality(p_member_ids) > 9
     or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select * into subscription from public.billing_subscriptions
    where brand_id = p_brand_id for update;
  if not found then return false; end if;
  select * into target from public.billing_mandate_replacements
    where id = p_replacement_id and subscription_id = subscription.id for update;
  if not found or target.downgrade_plan is null or target.closed_at is not null
     or target.cancel_requested_at is not null or target.activated_at is not null
     or coalesce(target.consenting_user_id, target.downgrade_owner_user_id) is distinct from p_actor
     or target.scheduled_start_at is distinct from subscription.paid_until
     or target.scheduled_start_at <= clock_timestamp() then
    return false;
  end if;

  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.client_workspace_owners
    where brand_id = p_brand_id and owner_user_id = p_actor for update;
  if not found or public.workspace_team_role(p_actor, p_brand_id) is distinct from 'owner' then
    return false;
  end if;

  select seat_limit into capacity from public.workspace_team_plan_entitlements
    where plan_version = target.plan_version;
  if capacity is null or cardinality(p_member_ids) > capacity - 1 or cardinality(p_member_ids) <> (
    select count(*) from public.workspace_team_members
    where brand_id = p_brand_id and status = 'active' and user_id <> p_actor and user_id = any(p_member_ids)
  ) then
    return false;
  end if;

  insert into public.workspace_team_downgrade_retention
    (replacement_id, brand_id, owner_user_id, retained_user_ids)
  values (target.id, p_brand_id, p_actor, p_member_ids)
  on conflict (replacement_id) do update set owner_user_id = excluded.owner_user_id,
    retained_user_ids = excluded.retained_user_ids, updated_at = clock_timestamp();
  return true;
end;
$$;

create or replace function public.workspace_team_roster(p_user_id text, p_brand_id text)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'ownerUserId', owners.owner_user_id,
    'paidEntitlements', (
      select jsonb_build_object(
        'planVersion', plan.plan_version,
        'seatLimit', plan.seat_limit,
        'customPermissions', plan.custom_permissions,
        'advancedAnalytics', plan.advanced_analytics
      )
      from public.workspace_team_paid_entitlements(owners.brand_id) as plan
    ),
    'scheduledDowngrade', (
      select jsonb_build_object(
        'replacementId', replacement.id,
        'effectiveAt', replacement.scheduled_start_at,
        'seatLimit', plan.seat_limit,
        'retainedUserIds', coalesce(preference.retained_user_ids, array[]::text[])
      )
      from public.billing_subscriptions as subscription
      join public.billing_mandate_replacements as replacement on replacement.subscription_id = subscription.id
      join public.workspace_team_plan_entitlements as plan on plan.plan_version = replacement.plan_version
      left join public.workspace_team_downgrade_retention as preference
        on preference.replacement_id = replacement.id and preference.owner_user_id = owners.owner_user_id
        and preference.brand_id = owners.brand_id
      where subscription.brand_id = owners.brand_id and replacement.downgrade_plan is not null
        and coalesce(replacement.consenting_user_id, replacement.downgrade_owner_user_id) = owners.owner_user_id
        and replacement.closed_at is null and replacement.cancel_requested_at is null
        and replacement.activated_at is null and replacement.scheduled_start_at = subscription.paid_until
        and replacement.scheduled_start_at > statement_timestamp()
      order by replacement.scheduled_start_at, replacement.id
      limit 1
    ),
    'members', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'userId', members.user_id,
          'role', members.role,
          'status', members.status,
          'createdAt', members.created_at,
          'permissionOverrides', coalesce((
            select jsonb_object_agg(overrides.permission, overrides.allowed)
            from public.workspace_team_permission_overrides as overrides
            where overrides.brand_id = members.brand_id and overrides.user_id = members.user_id
          ), '{}'::jsonb)
        ) order by members.created_at, members.user_id
      )
      from public.workspace_team_members as members
      where members.brand_id = owners.brand_id
        and members.user_id <> owners.owner_user_id
        and members.status in ('active', 'suspended')
    ), '[]'::jsonb)
  )
  from public.client_workspace_owners as owners
  where owners.brand_id = p_brand_id
    and owners.owner_user_id = p_user_id
    and public.workspace_team_role(p_user_id, p_brand_id) = 'owner';
$$;

create or replace function public.record_workspace_team_downgrade_notice(p_replacement_id uuid)
returns void language sql security definer set search_path = '' as $$
  insert into public.workspace_team_downgrade_notices(replacement_id,brand_id,owner_user_id,occurred_at)
  select replacement.id, subscription.brand_id, owner.owner_user_id, replacement.downgrade_observed_at
  from public.billing_mandate_replacements replacement
  join public.billing_subscriptions subscription on subscription.id = replacement.subscription_id
  join public.client_workspace_owners owner on owner.brand_id = subscription.brand_id
    and owner.owner_user_id = coalesce(replacement.consenting_user_id, replacement.downgrade_owner_user_id)
  join public.workspace_team_plan_entitlements current_plan on current_plan.plan_version = subscription.plan_version
  join public.workspace_team_plan_entitlements target_plan on target_plan.plan_version = replacement.plan_version
  where replacement.id = p_replacement_id
    and replacement.downgrade_plan is not null and replacement.provider_subscription_id is not null
    and replacement.provider_status = 'authenticated' and replacement.downgrade_observed_at is not null
    and replacement.downgrade_observed_at >= replacement.created_at
    and replacement.downgrade_observed_at <= clock_timestamp()
    and replacement.scheduled_start_at = subscription.paid_until
    and replacement.scheduled_start_at > clock_timestamp()
    and replacement.closed_at is null and replacement.cancel_requested_at is null and replacement.activated_at is null
    and target_plan.seat_limit < current_plan.seat_limit
  on conflict (replacement_id) do nothing;
$$;

create or replace function public.workspace_downgrade_notice_is_current(p_notice uuid, p_recipient text, p_at timestamptz)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.workspace_team_downgrade_notices notice
    join public.billing_mandate_replacements replacement on replacement.id = notice.replacement_id
    join public.billing_subscriptions subscription
      on subscription.id = replacement.subscription_id and subscription.brand_id = notice.brand_id
    join public.workspace_team_plan_entitlements current_plan on current_plan.plan_version = subscription.plan_version
    join public.workspace_team_plan_entitlements target_plan on target_plan.plan_version = replacement.plan_version
    where notice.replacement_id = p_notice and notice.owner_user_id = p_recipient
      and public.workspace_team_role(p_recipient, notice.brand_id) = 'owner'
      and coalesce(replacement.consenting_user_id, replacement.downgrade_owner_user_id) = p_recipient
      and replacement.downgrade_plan is not null
      and replacement.provider_subscription_id is not null and replacement.provider_status = 'authenticated'
      and replacement.downgrade_observed_at is not null
      and replacement.scheduled_start_at = subscription.paid_until and replacement.scheduled_start_at > p_at
      and replacement.closed_at is null and replacement.cancel_requested_at is null and replacement.activated_at is null
      and target_plan.seat_limit < current_plan.seat_limit
  );
$$;

-- Restore a missed notice for an open authenticated downgrade after transfer.
select public.record_workspace_team_downgrade_notice(replacement.id)
from public.billing_mandate_replacements replacement
where replacement.downgrade_plan is not null
  and replacement.consenting_user_id is distinct from replacement.downgrade_owner_user_id
  and replacement.consenting_user_id is not null
  and replacement.provider_status = 'authenticated'
  and replacement.downgrade_observed_at is not null
  and replacement.scheduled_start_at > statement_timestamp()
  and replacement.closed_at is null and replacement.cancel_requested_at is null
  and replacement.activated_at is null
  and not exists (
    select 1 from public.workspace_team_downgrade_notices notice
    where notice.replacement_id = replacement.id
  );
