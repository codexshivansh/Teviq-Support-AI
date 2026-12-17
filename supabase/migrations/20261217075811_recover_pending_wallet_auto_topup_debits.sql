alter table public.ai_wallet_auto_topup_reservations
  add column recovery_lease_id uuid,
  add column recovery_lease_until timestamptz,
  add column recovery_next_at timestamptz not null default now(),
  add column recovery_failures integer not null default 0 check (recovery_failures between 0 and 6),
  add column recovery_review_at timestamptz,
  add column recovery_review_reason text,
  add constraint auto_topup_recovery_lease_complete
    check ((recovery_lease_id is null) = (recovery_lease_until is null)),
  add constraint auto_topup_recovery_review_complete check (
    (recovery_review_at is null and recovery_review_reason is null)
    or (recovery_review_at is not null and recovery_review_reason is not null and
      recovery_review_reason in ('capture_pending_over_24h','provider_unavailable',
        'payment_evidence_conflict','provider_refund_observed'))
  );

create index ai_wallet_auto_topup_recovery_queue
  on public.ai_wallet_auto_topup_reservations(recovery_next_at, id)
  where dispatch_claimed_at is not null and completed_at is null and released_at is null;

create index ai_wallet_auto_topup_recovery_reviews
  on public.ai_wallet_auto_topup_reservations(recovery_review_at, id)
  where recovery_review_at is not null and completed_at is null;

-- This renewable lease schedules read-back. It never reopens the permanent
-- dispatch claim and cannot authorize a new external payment attempt.
create function public.claim_wallet_auto_topup_recovery(p_lease uuid)
returns table (reservation_id uuid, order_id text)
language plpgsql security definer set search_path = '' as $$
declare action_at timestamptz := clock_timestamp();
begin
  if p_lease is null then raise exception 'invalid_wallet_auto_topup_recovery_lease'; end if;
  return query
  with candidate as (
    select r.id from public.ai_wallet_auto_topup_reservations r
    where r.dispatch_claimed_at is not null and r.completed_at is null and r.released_at is null
      and r.dispatch_claimed_at <= action_at - interval '30 seconds'
      and r.recovery_next_at <= action_at
      and (r.recovery_lease_until is null or r.recovery_lease_until <= action_at)
    order by r.recovery_next_at, r.id limit 1 for update skip locked
  )
  update public.ai_wallet_auto_topup_reservations r
    set recovery_lease_id = p_lease, recovery_lease_until = action_at + interval '2 minutes'
    from candidate where r.id = candidate.id
    returning r.id, r.provider_order_id;
end $$;

create function public.finish_wallet_auto_topup_recovery(p_id uuid, p_lease uuid, p_result text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_auto_topup_reservations%rowtype;
  action_at timestamptz;
  observed_reason text;
  next_delay interval;
  failure_count integer;
begin
  if coalesce(p_result, '') not in ('settled','pending','unavailable','evidence_conflict','refund') then
    raise exception 'invalid_wallet_auto_topup_recovery_result';
  end if;
  select * into r from public.ai_wallet_auto_topup_reservations where id = p_id for update;
  action_at := clock_timestamp();
  if not found or p_lease is null or r.recovery_lease_id is distinct from p_lease or r.recovery_lease_until <= action_at
    or (p_result = 'settled' and r.completed_at is null) then return false; end if;

  if r.completed_at is null then
    observed_reason := case
      when p_result = 'refund' then 'provider_refund_observed'
      when p_result = 'evidence_conflict' then 'payment_evidence_conflict'
      when p_result = 'unavailable' and r.dispatch_claimed_at <= action_at - interval '24 hours' then 'provider_unavailable'
      when p_result = 'pending' and r.dispatch_claimed_at <= action_at - interval '24 hours' then 'capture_pending_over_24h'
    end;
  end if;
  -- Preserve stronger observations if a later read is unavailable or less
  -- conclusive. A separately verified late capture remains eligible.
  if r.recovery_review_reason = 'provider_refund_observed'
    or (r.recovery_review_reason = 'payment_evidence_conflict' and observed_reason is distinct from 'provider_refund_observed')
    then observed_reason := r.recovery_review_reason;
  end if;
  observed_reason := coalesce(observed_reason, r.recovery_review_reason);

  failure_count := case when p_result = 'unavailable' and r.completed_at is null
    then least(r.recovery_failures + 1, 6) else 0 end;
  next_delay := case when observed_reason is not null then interval '30 minutes'
    when failure_count > 0 then make_interval(secs => least(900, 60 * (1 << (failure_count - 1))))
    else interval '1 minute' end;

  update public.ai_wallet_auto_topup_reservations
    set recovery_lease_id = null, recovery_lease_until = null, recovery_next_at = action_at + next_delay,
    recovery_failures = failure_count, recovery_review_reason = observed_reason,
    recovery_review_at = case when observed_reason is not null then coalesce(r.recovery_review_at, action_at) end
    where id = p_id;
  return true;
end $$;

revoke all on function public.claim_wallet_auto_topup_recovery(uuid),
  public.finish_wallet_auto_topup_recovery(uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.claim_wallet_auto_topup_recovery(uuid),
  public.finish_wallet_auto_topup_recovery(uuid,uuid,text) to service_role;
