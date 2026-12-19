create function public.workspace_transfer_request_is_current(p_transfer uuid, p_checked_at timestamptz)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.workspace_ownership_transfer_requests transfer
    join public.workspace_team_members nominee
      on nominee.brand_id = transfer.brand_id and nominee.user_id = transfer.recipient_user_id
    where transfer.id = p_transfer and transfer.accepted_at is null and transfer.cancelled_at is null
      and transfer.expires_at > p_checked_at and nominee.status = 'active'
      and public.workspace_team_role(transfer.owner_user_id, transfer.brand_id) = 'owner'
  );
$$;
revoke all on function public.workspace_transfer_request_is_current(uuid, timestamptz)
  from public, anon, authenticated, service_role;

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
        and not public.workspace_transfer_request_is_current(outbox.transfer_id, checked_at)));

  select event_id into target
  from public.workspace_member_email_outbox outbox
  where brand_id = p_brand and recipient_user_id = p_recipient and state = 'queued'
    and next_attempt_at <= checked_at and (lease_until is null or lease_until <= checked_at)
    and (transfer_kind is null or transfer_kind not in ('ownership_transfer_requested', 'ownership_transfer_received')
      or public.workspace_transfer_request_is_current(outbox.transfer_id, checked_at))
  order by next_attempt_at, event_id
  for update skip locked limit 1;
  if not found then return null; end if;

  update public.workspace_member_email_outbox
  set lease = p_lease, lease_until = checked_at + interval '1 minute',
    attempts = attempts + 1, first_attempt_at = coalesce(first_attempt_at, checked_at)
  where event_id = target;

  return (select jsonb_build_object(
    'id', outbox.event_id, 'status', audit.new_status, 'role', audit.new_role, 'permission', audit.permission,
    'kind', coalesce(outbox.transfer_kind, outbox.invitation_kind, case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id = 'system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end)
  ) from public.workspace_member_email_outbox outbox
  left join public.workspace_team_member_audit audit on audit.id = outbox.audit_id
  where outbox.event_id = target);
end;
$$;

-- Check the same workspace lock used by membership and transfer mutations
-- immediately before handing a pending nomination notice to the provider.
create function public.confirm_workspace_transfer_email_lease(
  p_brand text, p_recipient text, p_id uuid, p_lease uuid
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  notice public.workspace_member_email_outbox%rowtype;
begin
  if p_brand is null or p_brand = 'teviq' or p_recipient is null or p_id is null or p_lease is null then
    return false;
  end if;
  perform 1 from public.brands where id = p_brand for update;
  select * into notice
  from public.workspace_member_email_outbox
  where event_id = p_id and brand_id = p_brand and recipient_user_id = p_recipient
    and state = 'queued' and lease = p_lease
    and transfer_kind in ('ownership_transfer_requested', 'ownership_transfer_received')
  for update;
  if not found or notice.lease_until <= clock_timestamp() then return false; end if;

  if not public.workspace_transfer_request_is_current(notice.transfer_id, clock_timestamp()) then
    update public.workspace_member_email_outbox
    set state = 'needs_review', lease = null, lease_until = null
    where event_id = notice.event_id;
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.claim_workspace_member_email(text, text, uuid),
  public.confirm_workspace_transfer_email_lease(text, text, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_member_email(text, text, uuid),
  public.confirm_workspace_transfer_email_lease(text, text, uuid, uuid)
  to service_role;
