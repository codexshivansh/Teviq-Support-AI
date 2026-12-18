create table public.workspace_team_downgrade_notices (
  replacement_id uuid primary key references public.billing_mandate_replacements(id) on delete restrict,
  brand_id text not null references public.brands(id) on delete restrict,
  owner_user_id text not null,
  occurred_at timestamptz not null
);
alter table public.workspace_team_downgrade_notices enable row level security;
revoke all on public.workspace_team_downgrade_notices from public, anon, authenticated, service_role;
create index workspace_team_downgrade_notice_recipient_idx
  on public.workspace_team_downgrade_notices (owner_user_id, occurred_at desc, replacement_id);

create function public.record_workspace_team_downgrade_notice(p_replacement_id uuid)
returns void language sql security definer set search_path = '' as $$
  insert into public.workspace_team_downgrade_notices(replacement_id,brand_id,owner_user_id,occurred_at)
  select replacement.id, subscription.brand_id, owner.owner_user_id, replacement.downgrade_observed_at
  from public.billing_mandate_replacements replacement
  join public.billing_subscriptions subscription on subscription.id = replacement.subscription_id
  join public.client_workspace_owners owner on owner.brand_id = subscription.brand_id
    and owner.owner_user_id = replacement.downgrade_owner_user_id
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
revoke all on function public.record_workspace_team_downgrade_notice(uuid)
  from public, anon, authenticated, service_role;

create function public.record_workspace_team_downgrade_notice_on_observation()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.record_workspace_team_downgrade_notice(new.id);
  return new;
end;
$$;
revoke all on function public.record_workspace_team_downgrade_notice_on_observation()
  from public, anon, authenticated, service_role;
create trigger record_workspace_team_downgrade_notice_on_observation
after update of downgrade_observed_at on public.billing_mandate_replacements
for each row when (
  new.downgrade_plan is not null and new.provider_status = 'authenticated'
  and new.downgrade_observed_at is distinct from old.downgrade_observed_at
)
execute function public.record_workspace_team_downgrade_notice_on_observation();

select public.record_workspace_team_downgrade_notice(id)
from public.billing_mandate_replacements
where downgrade_plan is not null and provider_status = 'authenticated'
  and downgrade_observed_at is not null and scheduled_start_at > statement_timestamp()
  and closed_at is null and cancel_requested_at is null and activated_at is null;

create or replace function public.workspace_team_activity_events(p_user_id text)
returns table (
  event_id text, brand_id text, occurred_at timestamptz, kind text,
  role text, member_status text, permission text, allowed boolean
)
language sql stable security invoker set search_path = '' as $$
  select 'member:' || audit.id, audit.brand_id, audit.occurred_at,
    case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id = 'system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end,
    audit.new_role, audit.new_status, audit.permission, audit.new_permission_allowed
  from public.workspace_team_member_audit audit where audit.member_user_id = p_user_id
  union all
  select 'invitation:' || invite.id, invite.brand_id, invite.accepted_at, 'invitation_accepted',
    invite.role, 'active', null, null
  from public.workspace_team_invitations invite
  where invite.accepted_user_id = p_user_id and invite.accepted_at is not null
  union all
  select 'invite-created:' || invite.id, invite.brand_id, invite.created_at, 'invitation_created',
    invite.role, null, null, null
  from public.workspace_team_invitations invite
  where invite.inviter_user_id = p_user_id
  union all
  select 'invite-ended:' || invite.id, invite.brand_id,
    coalesce(invite.accepted_at, invite.revoked_at, invite.expires_at),
    case when invite.accepted_at is not null then 'invitee_joined'
         when invite.revoked_at is not null then 'invitation_revoked'
         else 'invitation_expired' end,
    invite.role, null, null, null
  from public.workspace_team_invitations invite
  where invite.inviter_user_id = p_user_id and (
    invite.accepted_at is not null or invite.revoked_at is not null or invite.expires_at <= statement_timestamp()
  )
  union all
  select 'transfer-created:' || transfer.id, transfer.brand_id, transfer.created_at,
    case when transfer.owner_user_id = p_user_id then 'ownership_transfer_requested'
      else 'ownership_transfer_received' end,
    null, null, null, null
  from public.workspace_ownership_transfer_requests transfer
  where p_user_id in (transfer.owner_user_id, transfer.recipient_user_id)
  union all
  select 'transfer-ended:' || transfer.id, transfer.brand_id,
    coalesce(transfer.accepted_at, least(transfer.cancelled_at, transfer.expires_at)),
    case when transfer.accepted_at is not null then 'ownership_transfer_accepted'
         when transfer.cancelled_at < transfer.expires_at then 'ownership_transfer_cancelled'
         else 'ownership_transfer_expired' end,
    null, null, null, null
  from public.workspace_ownership_transfer_requests transfer
  where p_user_id in (transfer.owner_user_id, transfer.recipient_user_id)
    and (transfer.accepted_at is not null or transfer.cancelled_at is not null
      or transfer.expires_at <= statement_timestamp())
  union all
  select 'downgrade-scheduled:' || notice.replacement_id, notice.brand_id, notice.occurred_at,
    'seat_downgrade_scheduled', null, null, null, null
  from public.workspace_team_downgrade_notices notice where notice.owner_user_id = p_user_id;
$$;
