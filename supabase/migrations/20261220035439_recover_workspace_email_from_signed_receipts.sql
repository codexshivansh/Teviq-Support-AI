create index workspace_member_email_receipt_recovery_idx
  on public.workspace_member_email_outbox(brand_id, recipient_user_id, first_attempt_at, event_id)
  where delivery_recipient is not null and provider_id is null;

-- Treat a signed receipt bound to an attempted outbox event and its verified
-- destination as provider acceptance, independently of the final outcome.
create function public.recover_workspace_member_email_receipts(
  p_brand text, p_recipient text, p_checked_at timestamptz
) returns void language plpgsql security definer set search_path = '' as $$
declare
  receipt record;
begin
  for receipt in
    select outbox.event_id, evidence.email_id, binding.can_recover
    from public.workspace_member_email_outbox outbox
    cross join lateral (
      select count(distinct event.provider_email_id) as candidates,
        min(event.provider_email_id::text)::uuid as email_id
      from public.workspace_member_email_delivery_events event
      where event.outbox_event_id = outbox.event_id
    ) evidence
    cross join lateral (
      select evidence.candidates = 1
        and not exists (select from public.workspace_member_email_delivery_events other
          where other.provider_email_id = evidence.email_id and other.outbox_event_id <> outbox.event_id)
        and not exists (select from public.workspace_member_email_outbox other
          where other.provider_id = evidence.email_id and other.event_id <> outbox.event_id)
        as can_recover
    ) binding
    where outbox.brand_id = p_brand and outbox.recipient_user_id = p_recipient
      and outbox.delivery_recipient is not null and outbox.provider_id is null
      and outbox.first_attempt_at is not null and evidence.candidates > 0
      and (outbox.lease_until is null or outbox.lease_until <= p_checked_at)
      and (outbox.state = 'queued' or binding.can_recover)
    order by outbox.first_attempt_at, outbox.event_id
    for update of outbox skip locked limit 5
  loop
    begin
      update public.workspace_member_email_outbox
      set state = case when receipt.can_recover then 'accepted' else 'needs_review' end,
        provider_id = case when receipt.can_recover then receipt.email_id end,
        lease = null, lease_until = null
      where event_id = receipt.event_id;
    exception when unique_violation then
      update public.workspace_member_email_outbox set state = 'needs_review', lease = null, lease_until = null
      where event_id = receipt.event_id;
    end;
  end loop;
end;
$$;

revoke all on function public.recover_workspace_member_email_receipts(text,text,timestamptz)
  from public, anon, authenticated, service_role;

create or replace function public.claim_workspace_member_email(p_brand text, p_recipient text, p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_brand is null or p_brand = 'teviq' or p_recipient is null then return null; end if;

  perform public.recover_workspace_member_email_receipts(p_brand, p_recipient, checked_at);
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
    and not exists (select from public.workspace_member_email_delivery_events receipt
      where receipt.outbox_event_id = outbox.event_id)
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
