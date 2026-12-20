alter table public.ai_wallet_alert_emails
  add column delivery_recipient text check (
    delivery_recipient ~ '^((delivered|bounced|complained)([+][a-z0-9-]{1,40})?|suppressed)@resend[.]dev$'
  ),
  drop constraint ai_wallet_alert_emails_last_error_check,
  add constraint ai_wallet_alert_emails_last_error_check check (last_error in (
    'recipient_unverified', 'recipient_or_payload_changed', 'provider_rejected',
    'provider_uncertain', 'lookup_unavailable', 'send_window_expired', 'wallet_balance_recovered',
    'provider_receipt_conflict'
  ));

alter table public.ai_wallet_alert_delivery_events
  add column alert_id uuid references public.ai_wallet_alert_emails(alert_id) on delete cascade;
create index ai_wallet_alert_delivery_events_alert_idx
  on public.ai_wallet_alert_delivery_events(alert_id) where alert_id is not null;
create index ai_wallet_alert_emails_receipt_recovery_idx
  on public.ai_wallet_alert_emails(brand_id, next_attempt_at, alert_id)
  where delivery_recipient is not null and provider_email_id is null;

-- Keep the original payload and its idempotency key for jobs prepared by
-- the older worker. New jobs freeze the tagged payload and its recipient.
create function public.prepare_tagged_wallet_alert_delivery(
  p_alert uuid, p_lease uuid, p_owner text, p_fingerprint text,
  p_legacy_fingerprint text, p_recipient text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  job public.ai_wallet_alert_emails%rowtype;
  legacy boolean;
  decision text;
begin
  if coalesce(p_recipient,'') !~ '^((delivered|bounced|complained)([+][a-z0-9-]{1,40})?|suppressed)@resend[.]dev$'
  then return 'unavailable'; end if;

  select * into job from public.ai_wallet_alert_emails
  where alert_id = p_alert and lease_id = p_lease and status = 'queued';
  if not found or (job.delivery_recipient is not null and job.delivery_recipient <> p_recipient)
  then return 'unavailable'; end if;

  legacy := job.payload_fingerprint is not null and job.delivery_recipient is null;
  decision := public.prepare_wallet_alert_delivery(p_alert, p_lease, p_owner,
    case when legacy then p_legacy_fingerprint else p_fingerprint end);
  if decision is distinct from 'prepared' then return decision; end if;
  if legacy then return 'prepared_legacy'; end if;

  update public.ai_wallet_alert_emails
  set delivery_recipient = p_recipient
  where alert_id = p_alert and lease_id = p_lease;
  return 'prepared_tagged';
end;
$$;

create function public.record_tagged_wallet_alert_delivery(
  p_alert uuid, p_recipient text, p_webhook_id text, p_email_id uuid, p_type text, p_occurred_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  existing public.ai_wallet_alert_delivery_events%rowtype;
begin
  perform 1 from public.ai_wallet_alert_emails
  where alert_id = p_alert and delivery_recipient = p_recipient
    and (provider_email_id is null or provider_email_id = p_email_id)
  for no key update;
  if not found then return 'ignored'; end if;

  insert into public.ai_wallet_alert_delivery_events
    (webhook_id,provider_email_id,event_type,occurred_at,alert_id)
  values (p_webhook_id,p_email_id,p_type,p_occurred_at,p_alert)
  on conflict (webhook_id) do nothing;
  if found then return 'recorded'; end if;

  select * into strict existing from public.ai_wallet_alert_delivery_events where webhook_id = p_webhook_id for update;
  if (existing.provider_email_id,existing.event_type,existing.occurred_at)
      is distinct from (p_email_id,p_type,p_occurred_at)
    or (existing.alert_id is not null and existing.alert_id <> p_alert)
  then return 'conflict'; end if;
  if existing.alert_id is null then
    update public.ai_wallet_alert_delivery_events set alert_id = p_alert where webhook_id = p_webhook_id;
  end if;
  return 'replayed';
end;
$$;

create function public.recover_wallet_alert_delivery_receipts(p_brand text, p_checked_at timestamptz)
returns void language plpgsql security definer set search_path = '' as $$
declare
  receipt record;
begin
  for receipt in
    select job.alert_id, evidence.email_id, binding.can_recover
    from public.ai_wallet_alert_emails job
    cross join lateral (
      select count(distinct event.provider_email_id) as candidates,
        min(event.provider_email_id::text)::uuid as email_id
      from public.ai_wallet_alert_delivery_events event where event.alert_id = job.alert_id
    ) evidence
    cross join lateral (
      select evidence.candidates = 1
        and not exists (select from public.ai_wallet_alert_delivery_events other
          where other.provider_email_id = evidence.email_id and other.alert_id <> job.alert_id)
        and not exists (select from public.ai_wallet_alert_emails other
          where other.provider_email_id = evidence.email_id and other.alert_id <> job.alert_id)
        as can_recover
    ) binding
    where job.brand_id = p_brand and job.delivery_recipient is not null
      and job.provider_email_id is null and evidence.candidates > 0
      and (job.lease_until is null or job.lease_until <= p_checked_at)
      and (job.status = 'queued' or binding.can_recover)
    order by job.next_attempt_at, job.alert_id
    for update of job skip locked limit 5
  loop
    begin
      update public.ai_wallet_alert_emails
      set status = case when receipt.can_recover then 'accepted' else 'needs_review' end,
        provider_email_id = case when receipt.can_recover then receipt.email_id end,
        accepted_at = case when receipt.can_recover then p_checked_at end,
        last_error = case when not receipt.can_recover then 'provider_receipt_conflict' end,
        lease_id = null, lease_until = null
      where alert_id = receipt.alert_id;
    exception when unique_violation then
      update public.ai_wallet_alert_emails
      set status = 'needs_review', last_error = 'provider_receipt_conflict', lease_id = null, lease_until = null
      where alert_id = receipt.alert_id;
    end;
  end loop;
end;
$$;

revoke all on function public.prepare_tagged_wallet_alert_delivery(uuid,uuid,text,text,text,text),
  public.record_tagged_wallet_alert_delivery(uuid,text,text,uuid,text,timestamptz),
  public.recover_wallet_alert_delivery_receipts(text,timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.prepare_tagged_wallet_alert_delivery(uuid,uuid,text,text,text,text),
  public.record_tagged_wallet_alert_delivery(uuid,text,text,uuid,text,timestamptz)
  to service_role;

create or replace function public.claim_wallet_alert_email(p_brand text, p_lease uuid)
returns table (
  alert_id uuid, brand_id text, owner_user_id text, kind text, threshold_percent smallint, expires_at timestamptz
)
language plpgsql security definer set search_path = '' as $$
declare
  action_at timestamptz := clock_timestamp();
begin
  if p_brand is null or p_brand = '' or p_lease is null then
    raise exception 'Invalid wallet alert email claim';
  end if;

  perform public.recover_wallet_alert_delivery_receipts(p_brand, action_at);

  with closed as (
    select job.alert_id
    from public.ai_wallet_alert_emails job
    where job.brand_id=p_brand and job.status='queued'
      and (job.expires_at<=action_at or job.balance_recovered_at is not null)
      and (job.lease_until is null or job.lease_until<=action_at)
    order by job.expires_at,job.alert_id
    limit 50 for update skip locked
  )
  update public.ai_wallet_alert_emails job
  set status = case when job.payload_fingerprint is null then 'expired' else 'needs_review' end,
    last_error = case when job.balance_recovered_at is not null
      then 'wallet_balance_recovered' else 'send_window_expired' end,
    lease_id=null, lease_until=null
  from closed where job.alert_id=closed.alert_id;

  return query
    with candidate as (
      select job.alert_id
      from public.ai_wallet_alert_emails job
      where job.brand_id=p_brand and job.status='queued' and job.next_attempt_at<=action_at
        and job.expires_at>action_at and job.balance_recovered_at is null
        and not exists (select from public.ai_wallet_alert_delivery_events event
          where event.alert_id = job.alert_id)
        and (job.lease_until is null or job.lease_until<=action_at)
      order by job.next_attempt_at,job.alert_id
      limit 1 for update skip locked
    ), claimed as (
      update public.ai_wallet_alert_emails job
      set lease_id=p_lease, lease_until=action_at+interval '2 minutes',
        attempt_count=job.attempt_count+1
      from candidate where job.alert_id=candidate.alert_id
      returning job.alert_id,job.brand_id,job.expires_at
    )
    select claimed.alert_id,claimed.brand_id,case when subscription.brand_id is not null
        then coalesce(owner_claim.owner_user_id,subscription.owner_user_id) end,
      alert.kind,alert.threshold_percent,claimed.expires_at
    from claimed join public.ai_wallet_usage_alerts alert
      on alert.id=claimed.alert_id and alert.brand_id=claimed.brand_id
    left join public.billing_subscriptions subscription on subscription.brand_id=claimed.brand_id
    left join public.client_workspace_owners owner_claim on owner_claim.brand_id=claimed.brand_id;
end $$;

create or replace function public.wallet_alert_delivery_review(p_brand text)
returns jsonb language sql stable security definer set search_path = '' as $$
  with recent as (
    select a.id, a.kind, a.threshold_percent, a.created_at,
      j.provider_email_id,j.delivery_recipient,j.status,j.accepted_at,j.attempt_count,j.last_error
    from public.ai_wallet_usage_alerts a join public.ai_wallet_alert_emails j on j.alert_id = a.id
    where j.brand_id = p_brand and a.brand_id = p_brand
    order by a.created_at desc,a.id limit 51
  ), visible as (
    select r.id,r.kind,r.threshold_percent,r.created_at,r.status,r.accepted_at,r.attempt_count,r.last_error,
      e.event_type as delivery_status,e.occurred_at as delivery_at
    from recent r
    left join lateral (
      select event_type,occurred_at from public.ai_wallet_alert_delivery_events
      where provider_email_id = r.provider_email_id and r.status = 'accepted'
        and alert_id is not distinct from (case when r.delivery_recipient is not null then r.id end)
      order by (event_type = 'complained') desc,(event_type <> 'delayed') desc,occurred_at desc,
        (event_type <> 'delivered') desc,event_type
      limit 1
    ) e on true
    order by r.created_at desc,r.id limit 50
  )
  select jsonb_build_object(
    'alerts', coalesce((select jsonb_agg(to_jsonb(visible) order by created_at desc,id) from visible),'[]'::jsonb),
    'truncated', (select count(*) > 50 from recent)
  );
$$;
