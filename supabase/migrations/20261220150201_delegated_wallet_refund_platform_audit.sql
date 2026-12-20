-- Reuse the persisted grant and refund activity history in the owner-only
-- Platform audit. Revocation has its own stable event ID for keyset pagination.
alter table public.platform_wallet_refund_delegations
  add column revocation_audit_id uuid not null default gen_random_uuid() unique;

create index platform_wallet_refund_delegation_grant_audit_idx
  on public.platform_wallet_refund_delegations (granted_at desc, id desc);

create index platform_wallet_refund_delegation_revoke_audit_idx
  on public.platform_wallet_refund_delegations (revoked_at desc, revocation_audit_id desc)
  where revoked_at is not null;

create index platform_wallet_refund_activity_page_idx
  on public.platform_wallet_refund_activity (occurred_at desc, id desc);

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
         else jsonb_build_object('permission',permission,'memberId',(
           select scope.user_id from public.platform_team_workspace_scopes scope
           where scope.id=access.scope_id and scope.brand_id=access.brand_id
          )) end
         || case when change_details is null then '{}'::jsonb
           else jsonb_build_object('changes',change_details) end as details
       from public.platform_team_workspace_access_audit access
       where p_before_at is null or (accessed_at, id) < (p_before_at, p_before_id)
       order by accessed_at desc, id desc limit 50)
      union all
      (select id, occurred_at as event_at, jsonb_build_object(
        'action', action, 'actorId', actor_user_id, 'invitationId', invitation_id
       ) as details
       from public.platform_team_invitation_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      union all
      (select id, created_at as event_at, jsonb_build_object(
        'action', 'platform.ownership_transfer.requested', 'actorId', from_user_id,
        'transferId', id, 'fromUserId', from_user_id, 'toUserId', to_user_id
       ) as details
       from public.platform_team_owner_transfers
       where p_before_at is null or (created_at, id) < (p_before_at, p_before_id)
       order by created_at desc, id desc limit 50)
      union all
      (select resolution_audit_id, accepted_at as event_at, jsonb_build_object(
        'action', 'platform.ownership_transfer.accepted', 'actorId', to_user_id,
        'transferId', id, 'fromUserId', from_user_id, 'toUserId', to_user_id
       ) as details
       from public.platform_team_owner_transfers
       where accepted_at is not null
         and (p_before_at is null or (accepted_at, resolution_audit_id) < (p_before_at, p_before_id))
       order by accepted_at desc, resolution_audit_id desc limit 50)
      union all
      (select resolution_audit_id, cancelled_at as event_at, jsonb_build_object(
        'action', 'platform.ownership_transfer.cancelled', 'actorId', cancelled_by,
        'transferId', id, 'fromUserId', from_user_id, 'toUserId', to_user_id
       ) as details
       from public.platform_team_owner_transfers
       where cancelled_at is not null
         and (p_before_at is null or (cancelled_at, resolution_audit_id) < (p_before_at, p_before_id))
       order by cancelled_at desc, resolution_audit_id desc limit 50)
      union all
      (select grant_record.id, grant_record.granted_at as event_at, jsonb_build_object(
        'action', 'workspace.wallet_refund_permission.granted', 'actorId', grant_record.granted_by,
        'actorRole', 'platform_owner', 'brandId', scope.brand_id, 'scopeId', scope.id, 'memberId', scope.user_id,
        'delegationId', grant_record.id
       ) as details
       from public.platform_wallet_refund_delegations grant_record
       join public.platform_team_workspace_scopes scope on scope.id=grant_record.scope_id
       where p_before_at is null or (grant_record.granted_at, grant_record.id) < (p_before_at, p_before_id)
       order by grant_record.granted_at desc, grant_record.id desc limit 50)
      union all
      (select grant_record.revocation_audit_id, grant_record.revoked_at as event_at, jsonb_build_object(
        'action', case grant_record.revoked_reason when 'owner_revoked' then 'workspace.wallet_refund_permission.revoked'
                 else 'workspace.wallet_refund_permission.retired' end,
        'actorId', grant_record.revoked_by, 'brandId', scope.brand_id, 'scopeId', scope.id, 'memberId', scope.user_id,
        'delegationId', grant_record.id
       ) as details
       from public.platform_wallet_refund_delegations grant_record
       join public.platform_team_workspace_scopes scope on scope.id=grant_record.scope_id
       where grant_record.revoked_at is not null
         and (p_before_at is null or (grant_record.revoked_at, grant_record.revocation_audit_id) < (p_before_at, p_before_id))
       order by grant_record.revoked_at desc, grant_record.revocation_audit_id desc limit 50)
      union all
      (select activity.id, activity.occurred_at as event_at, jsonb_build_object(
        'action', 'workspace.wallet_refund.' || activity.action, 'actorId', activity.actor_user_id,
        'actorRole', 'cofounder_admin', 'brandId', scope.brand_id, 'scopeId', scope.id,
        'delegationId', grant_record.id, 'rechargeId', activity.recharge_id
       ) as details
       from public.platform_wallet_refund_activity activity
       join public.platform_wallet_refund_delegations grant_record on grant_record.id=activity.delegation_id
       join public.platform_team_workspace_scopes scope on scope.id=grant_record.scope_id
       where p_before_at is null or (activity.occurred_at, activity.id) < (p_before_at, p_before_id)
       order by activity.occurred_at desc, activity.id desc limit 50)
      order by event_at desc, id desc limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;
