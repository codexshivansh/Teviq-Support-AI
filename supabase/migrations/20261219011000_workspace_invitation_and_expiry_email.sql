alter table public.workspace_member_email_outbox
  add column invitation_id uuid references public.workspace_team_invitations(id) on delete cascade,
  add column invitation_kind text,
  drop constraint workspace_member_email_source_check,
  add constraint workspace_member_email_source_check check (
    (audit_id is not null and event_id=audit_id and transfer_id is null and transfer_kind is null
      and invitation_id is null and invitation_kind is null)
    or (audit_id is null and transfer_id is not null and transfer_kind is not null
      and invitation_id is null and invitation_kind is null and transfer_kind in (
        'ownership_transfer_requested','ownership_transfer_received','ownership_transfer_cancelled',
        'ownership_transfer_accepted','ownership_transfer_expired'
      ))
    or (audit_id is null and transfer_id is null and transfer_kind is null
      and invitation_id is not null and invitation_kind is not null and invitation_kind in (
        'invitation_accepted','invitee_joined','invitation_revoked','invitation_expired'
      ))
  );

create unique index workspace_member_email_invitation_recipient_idx
  on public.workspace_member_email_outbox(invitation_id,recipient_user_id,invitation_kind)
  where invitation_id is not null;

create function public.enqueue_workspace_invitation_lifecycle_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.accepted_at is null and new.accepted_at is not null then
    insert into public.workspace_member_email_outbox(event_id,invitation_id,invitation_kind,brand_id,recipient_user_id,occurred_at)
    values (gen_random_uuid(),new.id,'invitation_accepted',new.brand_id,new.accepted_user_id,new.accepted_at),
           (gen_random_uuid(),new.id,'invitee_joined',new.brand_id,new.inviter_user_id,new.accepted_at)
    on conflict (invitation_id,recipient_user_id,invitation_kind) where invitation_id is not null do nothing;
  elsif old.revoked_at is null and new.revoked_at < new.expires_at then
    insert into public.workspace_member_email_outbox(event_id,invitation_id,invitation_kind,brand_id,recipient_user_id,occurred_at)
    values (gen_random_uuid(),new.id,'invitation_revoked',new.brand_id,new.inviter_user_id,new.revoked_at)
    on conflict (invitation_id,recipient_user_id,invitation_kind) where invitation_id is not null do nothing;
  end if;
  return new;
end;
$$;
revoke all on function public.enqueue_workspace_invitation_lifecycle_email() from public, anon, authenticated, service_role;
create trigger enqueue_workspace_invitation_lifecycle_email_after_change
  after update of accepted_at,revoked_at on public.workspace_team_invitations
  for each row execute function public.enqueue_workspace_invitation_lifecycle_email();

create index workspace_transfer_email_expiry_idx
  on public.workspace_ownership_transfer_requests(brand_id,expires_at) where accepted_at is null;
create index workspace_invitation_email_expiry_idx
  on public.workspace_team_invitations(brand_id,inviter_user_id,expires_at) where accepted_at is null;

-- Time-based events are materialized only for the verified worker scope.
create function public.enqueue_workspace_email_expiries(p_brand text,p_recipient text,p_at timestamptz)
returns void language sql security invoker set search_path = '' as $$
  insert into public.workspace_member_email_outbox(event_id,transfer_id,transfer_kind,brand_id,recipient_user_id,occurred_at)
  select gen_random_uuid(),transfer.id,'ownership_transfer_expired',transfer.brand_id,p_recipient,transfer.expires_at
  from public.workspace_ownership_transfer_requests transfer
  where transfer.brand_id=p_brand and p_recipient in (transfer.owner_user_id,transfer.recipient_user_id)
    and transfer.accepted_at is null and (transfer.cancelled_at is null or transfer.cancelled_at >= transfer.expires_at)
    and transfer.expires_at > p_at-interval '24 hours' and transfer.expires_at <= p_at
    and not exists (
      select 1 from public.workspace_member_email_outbox email
      where email.transfer_id=transfer.id and email.recipient_user_id=p_recipient
        and email.transfer_kind='ownership_transfer_expired'
    )
  on conflict (transfer_id,recipient_user_id,transfer_kind) where transfer_id is not null do nothing;

  insert into public.workspace_member_email_outbox(event_id,invitation_id,invitation_kind,brand_id,recipient_user_id,occurred_at)
  select gen_random_uuid(),invite.id,'invitation_expired',invite.brand_id,p_recipient,invite.expires_at
  from public.workspace_team_invitations invite
  where invite.brand_id=p_brand and invite.inviter_user_id=p_recipient
    and invite.accepted_at is null and (invite.revoked_at is null or invite.revoked_at >= invite.expires_at)
    and invite.expires_at > p_at-interval '24 hours' and invite.expires_at <= p_at
    and not exists (
      select 1 from public.workspace_member_email_outbox email
      where email.invitation_id=invite.id and email.recipient_user_id=p_recipient
        and email.invitation_kind='invitation_expired'
    )
  on conflict (invitation_id,recipient_user_id,invitation_kind) where invitation_id is not null do nothing;
$$;
revoke all on function public.enqueue_workspace_email_expiries(text,text,timestamptz)
  from public, anon, authenticated, service_role;

create or replace function public.claim_workspace_member_email(p_brand text,p_recipient text,p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_brand is null or p_brand = 'teviq' or p_recipient is null then return null; end if;

  perform public.enqueue_workspace_email_expiries(p_brand,p_recipient,checked_at);

  update public.workspace_member_email_outbox outbox
  set state='needs_review',lease=null,lease_until=null
  where brand_id=p_brand and recipient_user_id=p_recipient and state='queued'
    and (lease_until is null or lease_until <= checked_at)
    and (attempts >= 8 or first_attempt_at <= checked_at-interval '2 hours'
      or occurred_at <= checked_at-interval '24 hours'
      or (transfer_kind in ('ownership_transfer_requested','ownership_transfer_received') and exists (
        select 1 from public.workspace_ownership_transfer_requests transfer
        where transfer.id=outbox.transfer_id
          and (transfer.accepted_at is not null or transfer.cancelled_at is not null or transfer.expires_at <= checked_at)
      )));

  select event_id into target
  from public.workspace_member_email_outbox outbox
  where brand_id=p_brand and recipient_user_id=p_recipient and state='queued'
    and next_attempt_at <= checked_at and (lease_until is null or lease_until <= checked_at)
    and (transfer_kind is null or transfer_kind not in ('ownership_transfer_requested','ownership_transfer_received')
      or exists (select 1 from public.workspace_ownership_transfer_requests transfer
        where transfer.id=outbox.transfer_id and transfer.accepted_at is null
          and transfer.cancelled_at is null and transfer.expires_at > checked_at))
  order by next_attempt_at,event_id
  for update skip locked limit 1;
  if not found then return null; end if;

  update public.workspace_member_email_outbox
  set lease=p_lease,lease_until=checked_at+interval '1 minute',
    attempts=attempts+1,first_attempt_at=coalesce(first_attempt_at,checked_at)
  where event_id=target;

  return (select jsonb_build_object(
    'id',outbox.event_id,'status',audit.new_status,'role',audit.new_role,'permission',audit.permission,
    'kind',coalesce(outbox.transfer_kind,outbox.invitation_kind,case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id='system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end)
  ) from public.workspace_member_email_outbox outbox
  left join public.workspace_team_member_audit audit on audit.id=outbox.audit_id
  where outbox.event_id=target);
end;
$$;
