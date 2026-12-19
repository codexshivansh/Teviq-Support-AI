create table public.workspace_team_capacity_notices (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete cascade,
  subscription_id uuid not null references public.billing_subscriptions(id) on delete cascade,
  owner_user_id text not null,
  paid_until timestamptz not null,
  seat_limit integer not null check (seat_limit > 0),
  occurred_at timestamptz not null,
  unique (subscription_id, owner_user_id, paid_until, seat_limit)
);
alter table public.workspace_team_capacity_notices enable row level security;
revoke all on public.workspace_team_capacity_notices from public, anon, authenticated, service_role;
create index workspace_team_capacity_notice_recipient_idx
  on public.workspace_team_capacity_notices (owner_user_id, occurred_at desc, id);
create index workspace_team_capacity_notice_brand_idx on public.workspace_team_capacity_notices (brand_id);

alter table public.workspace_member_email_outbox
  add column capacity_notice_id uuid references public.workspace_team_capacity_notices(id) on delete cascade,
  drop constraint workspace_member_email_source_check,
  add constraint workspace_member_email_source_check check (
    num_nonnulls(audit_id, transfer_id, invitation_id, downgrade_notice_id, capacity_notice_id) = 1
    and event_id = coalesce(audit_id, capacity_notice_id, event_id)
    and ((transfer_id is null and transfer_kind is null)
      or (transfer_id is not null and transfer_kind is not null and transfer_kind in (
        'ownership_transfer_requested', 'ownership_transfer_received', 'ownership_transfer_cancelled',
        'ownership_transfer_accepted', 'ownership_transfer_expired'
      )))
    and ((invitation_id is null and invitation_kind is null)
      or (invitation_id is not null and invitation_kind is not null and invitation_kind in (
        'invitation_accepted', 'invitee_joined', 'invitation_revoked', 'invitation_expired'
      )))
  );

create function public.record_workspace_seat_capacity_notice()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  checked_at timestamptz := clock_timestamp();
  workspace_owner text;
begin
  select owner_user_id into workspace_owner
  from public.client_workspace_owners where brand_id = new.brand_id;

  if public.workspace_team_role(workspace_owner, new.brand_id) is distinct from 'owner' then
    return new;
  end if;

  -- Invitation allocation and reactivation hold the subscription and workspace
  -- locks. These are the two successful transitions that can claim a new seat.
  with notice as (
    insert into public.workspace_team_capacity_notices(brand_id, subscription_id, owner_user_id, paid_until, seat_limit, occurred_at)
    select subscription.brand_id, subscription.id, workspace_owner, subscription.paid_until, plan.seat_limit, checked_at
    from public.billing_subscriptions subscription
    cross join lateral public.workspace_team_paid_entitlements(subscription.brand_id) plan
    where subscription.brand_id = new.brand_id and subscription.paid_until > checked_at
      and public.workspace_team_seats_claimed(subscription.brand_id, workspace_owner, checked_at) >= plan.seat_limit
    on conflict (subscription_id, owner_user_id, paid_until, seat_limit) do nothing
    returning id, brand_id, owner_user_id, occurred_at
  )
  insert into public.workspace_member_email_outbox(event_id, capacity_notice_id, brand_id, recipient_user_id, occurred_at)
  select id, id, brand_id, owner_user_id, occurred_at from notice;
  return new;
end;
$$;
revoke all on function public.record_workspace_seat_capacity_notice()
  from public, anon, authenticated, service_role;

create trigger record_workspace_invitation_capacity_notice
  after insert on public.workspace_team_invitations
  for each row when (new.accepted_at is null and new.revoked_at is null and new.expires_at > clock_timestamp())
  execute function public.record_workspace_seat_capacity_notice();

create trigger record_workspace_reactivation_capacity_notice
  after update of status on public.workspace_team_members
  for each row when (old.status = 'suspended' and new.status = 'active')
  execute function public.record_workspace_seat_capacity_notice();

create function public.workspace_capacity_notice_is_current(p_notice uuid, p_recipient text, p_at timestamptz)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.workspace_team_capacity_notices notice
    join public.billing_subscriptions subscription
      on subscription.id = notice.subscription_id and subscription.brand_id = notice.brand_id
    cross join lateral public.workspace_team_paid_entitlements(notice.brand_id) plan
    where notice.id = p_notice and notice.owner_user_id = p_recipient
      and public.workspace_team_role(p_recipient, notice.brand_id) = 'owner'
      and subscription.paid_until = notice.paid_until and subscription.paid_until > p_at
      and plan.seat_limit = notice.seat_limit
      and public.workspace_team_seats_claimed(notice.brand_id, p_recipient, p_at) >= notice.seat_limit
  );
$$;
revoke all on function public.workspace_capacity_notice_is_current(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;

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
  from public.workspace_team_downgrade_notices notice where notice.owner_user_id = p_user_id
  union all
  select 'seat-capacity:' || notice.id, notice.brand_id, notice.occurred_at,
    'seat_capacity_reached', null, null, null, null
  from public.workspace_team_capacity_notices notice
  where notice.owner_user_id = p_user_id
    and public.workspace_team_role(p_user_id, notice.brand_id) = 'owner';
$$;

create or replace function public.claim_workspace_member_email(p_brand text, p_recipient text, p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_brand is null or p_brand = 'teviq' or p_recipient is null then return null; end if;

  perform public.enqueue_workspace_email_expiries(p_brand, p_recipient, checked_at);

  update public.workspace_member_email_outbox outbox
  set state = 'needs_review', lease = null, lease_until = null
  where brand_id = p_brand and recipient_user_id = p_recipient and state = 'queued'
    and (lease_until is null or lease_until <= checked_at)
    and (attempts >= 8 or first_attempt_at <= checked_at - interval '2 hours'
      or occurred_at <= checked_at - interval '24 hours'
      or (transfer_kind in ('ownership_transfer_requested', 'ownership_transfer_received')
        and not public.workspace_transfer_request_is_current(outbox.transfer_id, checked_at))
      or (downgrade_notice_id is not null
        and not public.workspace_downgrade_notice_is_current(outbox.downgrade_notice_id, p_recipient, checked_at))
      or (capacity_notice_id is not null
        and not public.workspace_capacity_notice_is_current(outbox.capacity_notice_id, p_recipient, checked_at)));

  select event_id into target
  from public.workspace_member_email_outbox outbox
  where brand_id = p_brand and recipient_user_id = p_recipient and state = 'queued'
    and next_attempt_at <= checked_at and (lease_until is null or lease_until <= checked_at)
    and (transfer_kind is null or transfer_kind not in ('ownership_transfer_requested', 'ownership_transfer_received')
      or public.workspace_transfer_request_is_current(outbox.transfer_id, checked_at))
    and (downgrade_notice_id is null
      or public.workspace_downgrade_notice_is_current(outbox.downgrade_notice_id, p_recipient, checked_at))
    and (capacity_notice_id is null
      or public.workspace_capacity_notice_is_current(outbox.capacity_notice_id, p_recipient, checked_at))
  order by next_attempt_at, event_id
  for update skip locked limit 1;
  if not found then return null; end if;

  update public.workspace_member_email_outbox
  set lease = p_lease, lease_until = checked_at + interval '1 minute',
    attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at, checked_at)
  where event_id = target;

  return (select jsonb_build_object(
    'id', outbox.event_id, 'status', audit.new_status, 'role', audit.new_role, 'permission', audit.permission,
    'kind', coalesce(outbox.transfer_kind, outbox.invitation_kind, case
      when outbox.downgrade_notice_id is not null then 'seat_downgrade_scheduled'
      when outbox.capacity_notice_id is not null then 'seat_capacity_reached'
      when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id = 'system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end)
  ) from public.workspace_member_email_outbox outbox
  left join public.workspace_team_member_audit audit on audit.id = outbox.audit_id
  where outbox.event_id = target);
end;
$$;

create function public.confirm_workspace_capacity_email_lease(p_brand text, p_recipient text, p_id uuid, p_lease uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  notice public.workspace_member_email_outbox%rowtype;
  checked_at timestamptz;
begin
  if p_brand is null or p_brand = 'teviq' or p_recipient is null or p_id is null or p_lease is null then
    return false;
  end if;

  -- Check the previously claimed notice while excluding concurrent seat and owner changes.
  perform 1 from public.billing_subscriptions where brand_id = p_brand for share;
  perform 1 from public.brands where id = p_brand for share;
  select * into notice
  from public.workspace_member_email_outbox
  where event_id = p_id and brand_id = p_brand and recipient_user_id = p_recipient
    and state = 'queued' and lease = p_lease and capacity_notice_id is not null
  for update;
  checked_at := clock_timestamp();
  if not found or notice.lease_until <= checked_at then return false; end if;

  if not public.workspace_capacity_notice_is_current(notice.capacity_notice_id, p_recipient, checked_at) then
    update public.workspace_member_email_outbox
    set state = 'needs_review', lease = null, lease_until = null
    where event_id = notice.event_id;
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.confirm_workspace_capacity_email_lease(text, text, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.confirm_workspace_capacity_email_lease(text, text, uuid, uuid) to service_role;
