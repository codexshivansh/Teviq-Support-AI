alter table public.workspace_member_email_outbox
  add column downgrade_notice_id uuid references public.workspace_team_downgrade_notices(replacement_id) on delete cascade,
  drop constraint workspace_member_email_source_check,
  add constraint workspace_member_email_source_check check (
    (downgrade_notice_id is null and (
      (audit_id is not null and event_id = audit_id and transfer_id is null and transfer_kind is null
        and invitation_id is null and invitation_kind is null)
      or (audit_id is null and transfer_id is not null and transfer_kind is not null
        and invitation_id is null and invitation_kind is null and transfer_kind in (
          'ownership_transfer_requested', 'ownership_transfer_received', 'ownership_transfer_cancelled',
          'ownership_transfer_accepted', 'ownership_transfer_expired'
        ))
      or (audit_id is null and transfer_id is null and transfer_kind is null
        and invitation_id is not null and invitation_kind is not null and invitation_kind in (
          'invitation_accepted', 'invitee_joined', 'invitation_revoked', 'invitation_expired'
        ))
    ))
    or (downgrade_notice_id is not null and audit_id is null and transfer_id is null and transfer_kind is null
      and invitation_id is null and invitation_kind is null)
  );

create unique index workspace_member_email_downgrade_notice_idx
  on public.workspace_member_email_outbox(downgrade_notice_id)
  where downgrade_notice_id is not null;

create function public.workspace_downgrade_notice_is_current(p_notice uuid, p_recipient text, p_at timestamptz)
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
      and replacement.downgrade_owner_user_id = p_recipient and replacement.downgrade_plan is not null
      and replacement.provider_subscription_id is not null and replacement.provider_status = 'authenticated'
      and replacement.downgrade_observed_at is not null
      and replacement.scheduled_start_at = subscription.paid_until and replacement.scheduled_start_at > p_at
      and replacement.closed_at is null and replacement.cancel_requested_at is null and replacement.activated_at is null
      and target_plan.seat_limit < current_plan.seat_limit
  );
$$;
revoke all on function public.workspace_downgrade_notice_is_current(uuid, text, timestamptz)
  from public, anon, authenticated, service_role;

create function public.enqueue_workspace_downgrade_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.workspace_member_email_outbox(event_id, downgrade_notice_id, brand_id, recipient_user_id, occurred_at)
  values (gen_random_uuid(), new.replacement_id, new.brand_id, new.owner_user_id, new.occurred_at)
  on conflict (downgrade_notice_id) where downgrade_notice_id is not null do nothing;
  return new;
end;
$$;
revoke all on function public.enqueue_workspace_downgrade_email()
  from public, anon, authenticated, service_role;

create trigger enqueue_workspace_downgrade_email_after_notice
  after insert on public.workspace_team_downgrade_notices
  for each row execute function public.enqueue_workspace_downgrade_email();

-- Backfill only current notices inside the existing 24-hour dispatch window.
insert into public.workspace_member_email_outbox(event_id, downgrade_notice_id, brand_id, recipient_user_id, occurred_at)
select gen_random_uuid(), notice.replacement_id, notice.brand_id, notice.owner_user_id, notice.occurred_at
from public.workspace_team_downgrade_notices notice
where notice.occurred_at > statement_timestamp() - interval '24 hours'
  and public.workspace_downgrade_notice_is_current(notice.replacement_id, notice.owner_user_id, statement_timestamp())
on conflict (downgrade_notice_id) where downgrade_notice_id is not null do nothing;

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
        and not public.workspace_downgrade_notice_is_current(outbox.downgrade_notice_id, p_recipient, checked_at)));

  select event_id into target
  from public.workspace_member_email_outbox outbox
  where brand_id = p_brand and recipient_user_id = p_recipient and state = 'queued'
    and next_attempt_at <= checked_at and (lease_until is null or lease_until <= checked_at)
    and (transfer_kind is null or transfer_kind not in ('ownership_transfer_requested', 'ownership_transfer_received')
      or public.workspace_transfer_request_is_current(outbox.transfer_id, checked_at))
    and (downgrade_notice_id is null
      or public.workspace_downgrade_notice_is_current(outbox.downgrade_notice_id, p_recipient, checked_at))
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
      when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id = 'system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end)
  ) from public.workspace_member_email_outbox outbox
  left join public.workspace_team_member_audit audit on audit.id = outbox.audit_id
  where outbox.event_id = target);
end;
$$;

create function public.confirm_workspace_downgrade_email_lease(
  p_brand text, p_recipient text, p_id uuid, p_lease uuid
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  notice public.workspace_member_email_outbox%rowtype;
  replacement_id uuid;
begin
  if p_brand is null or p_brand = 'teviq' or p_recipient is null or p_id is null or p_lease is null then
    return false;
  end if;
  select downgrade_notice_id into replacement_id
  from public.workspace_member_email_outbox
  where event_id = p_id and brand_id = p_brand and recipient_user_id = p_recipient
    and state = 'queued' and lease = p_lease and downgrade_notice_id is not null;
  if not found then return false; end if;

  -- Follow billing ownership changes' lock order before checking the claimed notice.
  perform 1 from public.billing_subscriptions where brand_id = p_brand for share;
  perform 1 from public.brands where id = p_brand for share;
  perform 1 from public.billing_mandate_replacements where id = replacement_id for share;
  select * into notice
  from public.workspace_member_email_outbox
  where event_id = p_id and brand_id = p_brand and recipient_user_id = p_recipient
    and state = 'queued' and lease = p_lease and downgrade_notice_id = replacement_id
  for update;
  if not found or notice.lease_until <= clock_timestamp() then return false; end if;

  if not public.workspace_downgrade_notice_is_current(replacement_id, p_recipient, clock_timestamp()) then
    update public.workspace_member_email_outbox
    set state = 'needs_review', lease = null, lease_until = null
    where event_id = notice.event_id;
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.claim_workspace_member_email(text, text, uuid),
  public.confirm_workspace_downgrade_email_lease(text, text, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_member_email(text, text, uuid),
  public.confirm_workspace_downgrade_email_lease(text, text, uuid, uuid)
  to service_role;
