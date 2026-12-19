-- Queue new membership events alongside the existing in-app audit event.
create table public.workspace_member_email_outbox (
  event_id uuid primary key references public.workspace_team_member_audit(id) on delete cascade,
  brand_id text not null references public.brands(id) on delete cascade,
  recipient_user_id text not null,
  state text not null default 'queued' check (state in ('queued','accepted','needs_review')),
  attempts integer not null default 0 check (attempts between 0 and 8),
  next_attempt_at timestamptz not null default clock_timestamp(),
  first_attempt_at timestamptz,
  lease uuid,
  lease_until timestamptz,
  provider_id uuid,
  check ((lease is null) = (lease_until is null)),
  check ((state = 'accepted') = (provider_id is not null)),
  check (state = 'queued' or lease is null)
);

create index workspace_member_email_claim_idx
  on public.workspace_member_email_outbox(brand_id, recipient_user_id, next_attempt_at, event_id)
  where state = 'queued';
create unique index workspace_member_email_provider_idx
  on public.workspace_member_email_outbox(provider_id) where provider_id is not null;
alter table public.workspace_member_email_outbox enable row level security;
revoke all on public.workspace_member_email_outbox from public, anon, authenticated, service_role;

create function public.enqueue_workspace_member_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.previous_status is distinct from new.new_status
    or new.previous_role is distinct from new.new_role
    or new.permission is not null
  then
    insert into public.workspace_member_email_outbox(event_id,brand_id,recipient_user_id)
    values (new.id,new.brand_id,new.member_user_id);
  end if;
  return new;
end;
$$;

revoke all on function public.enqueue_workspace_member_email() from public, anon, authenticated, service_role;
create trigger enqueue_workspace_member_email_after_audit
  after insert on public.workspace_team_member_audit
  for each row execute function public.enqueue_workspace_member_email();

create function public.claim_workspace_member_email(p_brand text,p_recipient text,p_lease uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  target uuid;
  checked_at timestamptz := clock_timestamp();
begin
  if p_lease is null or p_brand is null or p_brand = 'teviq' or p_recipient is null then return null; end if;

  update public.workspace_member_email_outbox
  set state='needs_review',lease=null,lease_until=null
  where brand_id=p_brand and recipient_user_id=p_recipient and state='queued'
    and (lease_until is null or lease_until <= checked_at)
    and (attempts >= 8 or first_attempt_at <= checked_at-interval '2 hours'
      or exists (select from public.workspace_team_member_audit audit
        where audit.id=event_id and audit.occurred_at <= checked_at-interval '24 hours'));

  select event_id into target
  from public.workspace_member_email_outbox
  where brand_id=p_brand and recipient_user_id=p_recipient and state='queued'
    and next_attempt_at <= checked_at and (lease_until is null or lease_until <= checked_at)
  order by next_attempt_at,event_id
  for update skip locked limit 1;
  if not found then return null; end if;

  update public.workspace_member_email_outbox
  set lease=p_lease,lease_until=checked_at+interval '1 minute',
    attempts=attempts+1,first_attempt_at=coalesce(first_attempt_at,checked_at)
  where event_id=target;

  return (select jsonb_build_object(
    'id',audit.id,'status',audit.new_status,'role',audit.new_role,'permission',audit.permission,
    'kind',case when audit.permission is not null then 'permission_changed'
      when audit.new_role is not null then 'role_changed'
      when audit.actor_user_id='system:billing_seat_reconciliation' then 'seat_limit_changed'
      else 'membership_status_changed' end
  ) from public.workspace_team_member_audit audit where audit.id=target);
end;
$$;

create function public.finish_workspace_member_email(
  p_id uuid,p_lease uuid,p_state text,p_provider_id uuid
)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_state is null or p_state not in ('queued','accepted','needs_review')
    or ((p_state='accepted') <> (p_provider_id is not null))
  then return false; end if;

  update public.workspace_member_email_outbox
  set state=p_state,provider_id=p_provider_id,lease=null,lease_until=null,
    next_attempt_at=clock_timestamp()+interval '1 minute'
  where event_id=p_id and state='queued' and lease=p_lease and lease_until > clock_timestamp();
  return found;
end;
$$;

revoke all on function public.claim_workspace_member_email(text,text,uuid),
  public.finish_workspace_member_email(uuid,uuid,text,uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_workspace_member_email(text,text,uuid),
  public.finish_workspace_member_email(uuid,uuid,text,uuid)
  to service_role;
