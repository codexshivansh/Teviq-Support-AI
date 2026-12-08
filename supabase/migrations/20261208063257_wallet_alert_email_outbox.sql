-- New alert events are queued atomically. Old dashboard alerts are not emailed
-- after a later activation, and existing usage accounting is preserved.
create table public.ai_wallet_alert_emails (
  alert_id uuid primary key references public.ai_wallet_usage_alerts(id) on delete cascade,
  brand_id text not null references public.brands(id),
  expires_at timestamptz not null,
  status text not null default 'queued' check (status in ('queued', 'accepted', 'needs_review', 'expired')),
  next_attempt_at timestamptz not null default statement_timestamp(),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  lease_id uuid,
  lease_until timestamptz,
  payload_fingerprint text check (payload_fingerprint ~ '^[0-9a-f]{64}$'),
  provider_email_id uuid unique,
  accepted_at timestamptz,
  last_error text check (last_error in (
    'recipient_unverified', 'recipient_or_payload_changed', 'provider_rejected',
    'provider_uncertain', 'lookup_unavailable', 'send_window_expired'
  )),
  check ((lease_id is null) = (lease_until is null)),
  check (status = 'queued' or lease_id is null),
  check ((status = 'accepted') = (provider_email_id is not null and accepted_at is not null)),
  check ((provider_email_id is null) = (accepted_at is null))
);

create index ai_wallet_alert_emails_ready_idx
  on public.ai_wallet_alert_emails (brand_id, next_attempt_at, alert_id) where status = 'queued';

create index ai_wallet_alert_emails_expiry_idx
  on public.ai_wallet_alert_emails (brand_id, expires_at) where status = 'queued';

alter table public.ai_wallet_alert_emails enable row level security;
revoke all on public.ai_wallet_alert_emails from public, anon, authenticated, service_role;

create function public.enqueue_wallet_alert_email()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.ai_wallet_alert_emails (alert_id, brand_id, expires_at)
  values (new.id, new.brand_id, new.created_at + interval '23 hours');
  return null;
end;
$$;
revoke all on function public.enqueue_wallet_alert_email() from public, anon, authenticated, service_role;

create trigger enqueue_wallet_alert_email
  after insert on public.ai_wallet_usage_alerts
  for each row execute function public.enqueue_wallet_alert_email();

create function public.claim_wallet_alert_email(p_brand text, p_lease uuid)
returns table (
  alert_id uuid, brand_id text, owner_user_id text, kind text, threshold_percent smallint, expires_at timestamptz
)
language plpgsql security definer set search_path = '' as $$
begin
  if p_brand is null or p_brand = '' or p_lease is null then
    raise exception 'Invalid wallet alert email claim';
  end if;

  with expired as (
    select job.alert_id
    from public.ai_wallet_alert_emails job
    where job.brand_id = p_brand and job.status = 'queued' and job.expires_at <= now()
      and (job.lease_until is null or job.lease_until <= now())
    order by job.expires_at
    limit 50 for update skip locked
  )
  update public.ai_wallet_alert_emails job
  set status = case when job.payload_fingerprint is null then 'expired' else 'needs_review' end,
    last_error = 'send_window_expired', lease_id = null, lease_until = null
  from expired where job.alert_id = expired.alert_id;

  return query
    with candidate as (
      select job.alert_id
      from public.ai_wallet_alert_emails job
      where job.brand_id = p_brand and job.status = 'queued' and job.next_attempt_at <= now()
        and job.expires_at > now() and (job.lease_until is null or job.lease_until <= now())
      order by job.next_attempt_at, job.alert_id
      limit 1 for update skip locked
    ), claimed as (
      update public.ai_wallet_alert_emails job
      set lease_id = p_lease, lease_until = now() + interval '2 minutes',
        attempt_count = job.attempt_count + 1
      from candidate where job.alert_id = candidate.alert_id
      returning job.alert_id, job.brand_id, job.expires_at
    )
    select claimed.alert_id, claimed.brand_id, subscription.owner_user_id,
      alert.kind, alert.threshold_percent, claimed.expires_at
    from claimed join public.ai_wallet_usage_alerts alert on alert.id = claimed.alert_id
    left join public.billing_subscriptions subscription on subscription.brand_id = claimed.brand_id;
end;
$$;

create function public.prepare_wallet_alert_email(
  p_alert uuid, p_lease uuid, p_owner text, p_fingerprint text
) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_owner is null or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then return false; end if;
  update public.ai_wallet_alert_emails job
  set payload_fingerprint = p_fingerprint
  where job.alert_id = p_alert and job.lease_id = p_lease and job.lease_until > now()
    and job.status = 'queued' and job.expires_at > now()
    and (job.payload_fingerprint is null or job.payload_fingerprint = p_fingerprint)
    and exists (
      select 1 from public.billing_subscriptions subscription
      where subscription.brand_id = job.brand_id and subscription.owner_user_id = p_owner
    );
  return found;
end;
$$;

create function public.finish_wallet_alert_email(
  p_alert uuid, p_lease uuid, p_status text, p_provider_id uuid, p_error text
) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_status is null or p_status not in ('queued','needs_review','accepted')
    or (p_status = 'accepted' and (p_provider_id is null or p_error is not null))
    or (p_status <> 'accepted' and (p_provider_id is not null or p_error is null)) then
    raise exception 'Invalid wallet alert email result';
  end if;
  update public.ai_wallet_alert_emails job
  set status = p_status, lease_id = null, lease_until = null,
    provider_email_id = p_provider_id,
    accepted_at = case when p_status = 'accepted' then now() end,
    next_attempt_at = now() + least(job.attempt_count, 12) * interval '5 minutes',
    last_error = p_error
  where job.alert_id = p_alert and job.lease_id = p_lease and job.lease_until > now()
    and job.status = 'queued' and (p_status <> 'accepted' or job.payload_fingerprint is not null);
  return found;
end;
$$;

revoke all on function public.claim_wallet_alert_email(text,uuid),
  public.prepare_wallet_alert_email(uuid,uuid,text,text),
  public.finish_wallet_alert_email(uuid,uuid,text,uuid,text) from public, anon, authenticated;
grant execute on function public.claim_wallet_alert_email(text,uuid),
  public.prepare_wallet_alert_email(uuid,uuid,text,text),
  public.finish_wallet_alert_email(uuid,uuid,text,uuid,text) to service_role;
