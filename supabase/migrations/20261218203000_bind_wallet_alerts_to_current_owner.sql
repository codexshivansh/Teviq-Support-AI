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

create or replace function public.prepare_wallet_alert_delivery(
  p_alert uuid, p_lease uuid, p_owner text, p_fingerprint text
) returns text
language plpgsql security definer set search_path = '' as $$
declare
  alert public.ai_wallet_usage_alerts%rowtype;
  job public.ai_wallet_alert_emails%rowtype;
  principal numeric;
  current_owner text;
  action_at timestamptz;
begin
  if p_owner is null or p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then return 'unavailable'; end if;
  select * into alert from public.ai_wallet_usage_alerts where id=p_alert;
  if not found then return 'unavailable'; end if;

  -- Serialize recipient preparation with the workspace ownership change.
  perform 1 from public.brands where id=alert.brand_id and is_active for update;
  if not found then return 'unavailable'; end if;
  select coalesce(owner_claim.owner_user_id,subscription.owner_user_id) into current_owner
    from public.billing_subscriptions subscription
    left join public.client_workspace_owners owner_claim on owner_claim.brand_id=subscription.brand_id
    where subscription.brand_id=alert.brand_id;
  if current_owner is distinct from p_owner then return 'unavailable'; end if;

  -- Match wallet recovery's account-before-outbox lock order, and recheck the
  -- balance only here, after the external recipient lookup and before send.
  if alert.kind='low_prepaid' then
    select available_subpaise::numeric+reserved_subpaise into principal
      from public.ai_credit_accounts where brand_id=alert.brand_id for update;
    if not found then return 'unavailable'; end if;
  end if;
  select * into job from public.ai_wallet_alert_emails
    where alert_id=p_alert and brand_id=alert.brand_id and lease_id=p_lease and status='queued' for update;
  if not found then return 'unavailable'; end if;
  action_at := clock_timestamp();
  if job.lease_until<=action_at or job.expires_at<=action_at
    or (job.payload_fingerprint is not null and job.payload_fingerprint<>p_fingerprint)
  then return 'unavailable'; end if;

  if alert.kind='low_prepaid' then
    if job.balance_recovered_at is not null or principal>=100000000 then
      -- A previously prepared send may already have reached the provider.
      -- Keep the audit row and uncertainty instead of sending again.
      update public.ai_wallet_alert_emails
      set status=case when job.payload_fingerprint is null then 'expired' else 'needs_review' end,
        balance_recovered_at=coalesce(job.balance_recovered_at,action_at),
        last_error='wallet_balance_recovered', lease_id=null, lease_until=null
      where alert_id=p_alert;
      return case when job.payload_fingerprint is null then 'skipped' else 'needs_review' end;
    end if;
    if public.wallet_auto_topup_threshold_status(alert.brand_id,principal,99999999)='funding_pending' then
      update public.ai_wallet_alert_emails
      set next_attempt_at=action_at+interval '1 minute', lease_id=null, lease_until=null,
        attempt_count=greatest(0,job.attempt_count-1)
      where alert_id=p_alert;
      return 'deferred';
    end if;
  end if;

  update public.ai_wallet_alert_emails set payload_fingerprint=p_fingerprint where alert_id=p_alert;
  return 'prepared';
end;
$$;
revoke all on function public.prepare_wallet_alert_delivery(uuid,uuid,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.prepare_wallet_alert_delivery(uuid,uuid,text,text) to service_role;
