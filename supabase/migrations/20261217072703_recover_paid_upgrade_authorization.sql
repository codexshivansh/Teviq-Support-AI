-- Use the existing service-only lease for pending authorization read-back.
create or replace function public.claim_paid_upgrade_recovery(p_lease uuid)
returns table (quote_id uuid, brand_id text, owner_user_id text, period_end timestamptz)
language plpgsql security definer set search_path = '' as $$
declare action_at timestamptz := clock_timestamp();
begin
  if p_lease is null then raise exception 'invalid_upgrade_recovery_lease'; end if;
  return query
  with candidate as (
    select i.quote_id
    from public.billing_paid_upgrade_intents i
    join public.billing_paid_upgrade_quotes q on q.id = i.quote_id
    join public.billing_subscriptions s on s.id = i.subscription_id
    where i.applied_at is null and i.closed_aborted_at is null and i.closed_unstarted_at is null
      and i.recovery_review_at is null and i.recovery_next_at <= action_at
      and (i.recovery_lease_until is null or i.recovery_lease_until <= action_at)
      and (i.proration_claimed_at is not null or i.abort_requested_at is not null
        or s.cancel_requested_at is not null or q.expires_at <= action_at
        or (i.provider_bound_at is not null and i.predecessor_pause_verified_at is not null
          and i.mandate_authorization_verified_at is null and q.expires_at > action_at
          and not (s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required)))
    order by i.recovery_next_at, i.quote_id
    limit 1 for update of i skip locked
  ), claimed as (
    update public.billing_paid_upgrade_intents i
      set recovery_lease_id = p_lease, recovery_lease_until = action_at + interval '10 minutes'
      from candidate where i.quote_id = candidate.quote_id
      returning i.quote_id, i.subscription_id
  )
  select claimed.quote_id, s.brand_id, q.owner_user_id, q.period_end
    from claimed join public.billing_paid_upgrade_quotes q on q.id = claimed.quote_id
    join public.billing_subscriptions s on s.id = claimed.subscription_id;
end $$;
