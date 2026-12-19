alter table public.workspace_member_email_outbox
  add column audit_id uuid references public.workspace_team_member_audit(id) on delete cascade,
  add column transfer_id uuid references public.workspace_ownership_transfer_requests(id) on delete cascade,
  add column transfer_kind text,
  add column occurred_at timestamptz;

update public.workspace_member_email_outbox outbox
set audit_id=audit.id,occurred_at=audit.occurred_at
from public.workspace_team_member_audit audit where audit.id=outbox.event_id;

alter table public.workspace_member_email_outbox
  alter column occurred_at set not null,
  drop constraint workspace_member_email_outbox_event_id_fkey,
  add constraint workspace_member_email_source_check check (
    (audit_id is not null and event_id=audit_id and transfer_id is null and transfer_kind is null)
    or (audit_id is null and transfer_id is not null and transfer_kind is not null and transfer_kind in (
      'ownership_transfer_requested','ownership_transfer_received','ownership_transfer_cancelled','ownership_transfer_accepted'
    ))
  );

create unique index workspace_member_email_transfer_recipient_idx
  on public.workspace_member_email_outbox(transfer_id,recipient_user_id,transfer_kind)
  where transfer_id is not null;

create or replace function public.enqueue_workspace_member_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Ownership acceptance has its own participant-specific notices.
  if new.previous_role is not distinct from 'owner' or new.new_role is not distinct from 'owner' then
    return new;
  end if;
  if new.previous_status is distinct from new.new_status
    or new.previous_role is distinct from new.new_role
    or new.permission is not null
  then
    insert into public.workspace_member_email_outbox(event_id,audit_id,brand_id,recipient_user_id,occurred_at)
    values (new.id,new.id,new.brand_id,new.member_user_id,new.occurred_at);
  end if;
  return new;
end;
$$;

create function public.enqueue_workspace_transfer_email()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  kind text;
  event_at timestamptz;
begin
  if tg_op='INSERT' then
    if new.accepted_at is not null or new.cancelled_at is not null then return new; end if;
    event_at := new.created_at;
  elsif old.accepted_at is null and new.accepted_at is not null then
    kind := 'ownership_transfer_accepted';
    event_at := new.accepted_at;
  elsif old.cancelled_at is null and new.cancelled_at < new.expires_at then
    kind := 'ownership_transfer_cancelled';
    event_at := new.cancelled_at;
  else
    return new;
  end if;

  insert into public.workspace_member_email_outbox(event_id,transfer_id,transfer_kind,brand_id,recipient_user_id,occurred_at)
  values
    (gen_random_uuid(),new.id,coalesce(kind,'ownership_transfer_requested'),new.brand_id,new.owner_user_id,event_at),
    (gen_random_uuid(),new.id,coalesce(kind,'ownership_transfer_received'),new.brand_id,new.recipient_user_id,event_at)
  on conflict (transfer_id,recipient_user_id,transfer_kind) where transfer_id is not null do nothing;
  return new;
end;
$$;
revoke all on function public.enqueue_workspace_transfer_email() from public, anon, authenticated, service_role;

create trigger enqueue_workspace_transfer_email_after_change
  after insert or update of accepted_at,cancelled_at on public.workspace_ownership_transfer_requests
  for each row execute function public.enqueue_workspace_transfer_email();

create or replace function public.claim_workspace_member_email(p_brand text,p_recipient text,p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_brand is null or p_brand = 'teviq' or p_recipient is null then return null; end if;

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
    'kind',coalesce(outbox.transfer_kind,case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id='system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end)
  ) from public.workspace_member_email_outbox outbox
  left join public.workspace_team_member_audit audit on audit.id=outbox.audit_id
  where outbox.event_id=target);
end;
$$;
