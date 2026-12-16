alter table public.billing_paid_upgrade_intents
  add column recovery_lease_id uuid,
  add column recovery_lease_until timestamptz,
  add column recovery_next_at timestamptz not null default now(),
  add column recovery_failures integer not null default 0 check (recovery_failures between 0 and 10),
  add column recovery_review_at timestamptz,
  add column paid_handoff_hold_at timestamptz,
  add column paid_handoff_hold_reason text,
  add column paid_handoff_candidate_closed_at timestamptz,
  add constraint paid_upgrade_recovery_lease_complete check ((recovery_lease_id is null) = (recovery_lease_until is null)),
  add constraint paid_upgrade_paid_handoff_hold_evidence check (
    (paid_handoff_hold_at is null and paid_handoff_hold_reason is null and paid_handoff_candidate_closed_at is null)
    or (paid_handoff_hold_at is not null and applied_at is null and paid_handoff_hold_reason is not null
      and paid_handoff_hold_reason in ('customer_cancelled','late_capture','paid_abort','partial_payment',
        'financial_review','handoff_window_elapsed')
      and (paid_handoff_candidate_closed_at is null or paid_handoff_candidate_closed_at >= paid_handoff_hold_at))
  );
create index billing_paid_upgrade_recovery_queue
  on public.billing_paid_upgrade_intents(recovery_next_at,quote_id)
  where applied_at is null and closed_aborted_at is null and closed_unstarted_at is null and recovery_review_at is null;

create function public.wake_paid_upgrade_recovery()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.recovery_next_at := least(new.recovery_next_at,clock_timestamp());
  return new;
end $$;
revoke all on function public.wake_paid_upgrade_recovery() from public, anon, authenticated, service_role;
create trigger wake_paid_upgrade_recovery_on_evidence
before update of proration_claimed_at, proration_verified_at, proration_partial_review_at, abort_requested_at
on public.billing_paid_upgrade_intents
for each row when (
  old.proration_claimed_at is distinct from new.proration_claimed_at
  or old.proration_verified_at is distinct from new.proration_verified_at
  or old.proration_partial_review_at is distinct from new.proration_partial_review_at
  or old.abort_requested_at is distinct from new.abort_requested_at
) execute function public.wake_paid_upgrade_recovery();

create function public.claim_paid_upgrade_recovery(p_lease uuid)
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
        or s.cancel_requested_at is not null or q.expires_at <= action_at)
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

create function public.finish_paid_upgrade_recovery(p_quote uuid, p_lease uuid, p_result text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare action_at timestamptz := clock_timestamp();
begin
  if coalesce(p_result,'') not in ('done','waiting','retry','review') then
    raise exception 'invalid_upgrade_recovery_result';
  end if;
  update public.billing_paid_upgrade_intents i
    set recovery_lease_id = null, recovery_lease_until = null,
      recovery_failures = case when p_result = 'retry' then least(i.recovery_failures + 1,10) else 0 end,
      recovery_next_at = action_at + case
        when greatest(i.proration_claimed_at,i.proration_verified_at,i.proration_partial_review_at,i.abort_requested_at)
          > i.recovery_lease_until - interval '10 minutes' then interval '0 seconds'
        when p_result = 'retry' then make_interval(secs => least(300,60 * power(2,least(i.recovery_failures,3))))
        else interval '1 minute' end,
      recovery_review_at = case when p_result = 'review' and i.applied_at is null and i.closed_aborted_at is null
        and i.closed_unstarted_at is null then action_at else null end
    where i.quote_id = p_quote and i.recovery_lease_id = p_lease and i.recovery_lease_until > action_at
      and (p_result <> 'done' or i.applied_at is not null or i.closed_aborted_at is not null or i.closed_unstarted_at is not null);
  return found;
end $$;

create function public.record_paid_upgrade_partial_observation(
  p_quote uuid, p_brand text, p_owner text, p_link text, p_paid integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s_id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  if i.proration_bound_at is null or p_link is distinct from i.proration_link_id or p_paid is null
     or p_paid <= 0 or p_paid >= q.total_paise or i.proration_outcome is not null then
    raise exception 'paid_upgrade_partial_payment_unverified';
  end if;
  update public.billing_paid_upgrade_intents
    set proration_partial_review_at = coalesce(proration_partial_review_at,clock_timestamp())
    where quote_id = q.id returning * into i;
  return i;
end $$;

-- A paid or partially paid upgrade that cannot be applied keeps its money
-- evidence and holds both grant and predecessor restoration for review.
create function public.hold_unapplicable_paid_upgrade(p_quote uuid, p_brand text, p_owner text)
returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  reason text;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  if i.applied_at is not null or i.paid_handoff_hold_at is not null
     or i.closed_aborted_at is not null or i.closed_unstarted_at is not null then return i; end if;
  action_at := clock_timestamp();
  if i.proration_partial_review_at is not null then
    reason := 'partial_payment';
  elsif i.proration_outcome = 'captured' then
    reason := case
      when s.cancel_requested_at is not null then 'customer_cancelled'
      when i.abort_requested_at is not null then 'paid_abort'
      when i.proration_outcome_at >= i.proration_expires_at then 'late_capture'
      when s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required then 'financial_review'
      when q.period_end <= action_at + interval '1 minute' and i.retirement_started_at is null then 'handoff_window_elapsed'
      when q.period_end <= action_at then 'handoff_window_elapsed'
    end;
  end if;
  if reason is null then return i; end if;
  update public.billing_paid_upgrade_intents
    set paid_handoff_hold_at = action_at, paid_handoff_hold_reason = reason
    where quote_id = q.id returning * into i;
  return i;
end $$;

create function public.record_held_upgrade_candidate_closed(
  p_quote uuid, p_brand text, p_owner text, p_candidate text, p_status text, p_paid_count integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  i public.billing_paid_upgrade_intents%rowtype;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select a.* into strict i from public.billing_paid_upgrade_intents a
    join public.billing_paid_upgrade_quotes q on q.id = a.quote_id
    where a.quote_id = p_quote and a.subscription_id = s_id and q.owner_user_id = p_owner;
  if i.paid_handoff_hold_at is null or i.applied_at is not null or i.provider_bound_at is null
     or p_candidate is distinct from i.provider_subscription_id
     or coalesce(p_status,'') not in ('cancelled','expired') or p_paid_count is distinct from 0 then
    raise exception 'paid_upgrade_held_candidate_closure_unverified';
  end if;
  update public.billing_paid_upgrade_intents
    set paid_handoff_candidate_closed_at = coalesce(paid_handoff_candidate_closed_at,clock_timestamp())
    where quote_id = p_quote returning * into i;
  return i;
end $$;

revoke all on function
  public.claim_paid_upgrade_recovery(uuid), public.finish_paid_upgrade_recovery(uuid,uuid,text),
  public.record_paid_upgrade_partial_observation(uuid,text,text,text,integer),
  public.hold_unapplicable_paid_upgrade(uuid,text,text),
  public.record_held_upgrade_candidate_closed(uuid,text,text,text,text,integer)
from public, anon, authenticated;
grant execute on function
  public.claim_paid_upgrade_recovery(uuid), public.finish_paid_upgrade_recovery(uuid,uuid,text),
  public.record_paid_upgrade_partial_observation(uuid,text,text,text,integer),
  public.hold_unapplicable_paid_upgrade(uuid,text,text),
  public.record_held_upgrade_candidate_closed(uuid,text,text,text,text,integer)
to service_role;

create or replace function public.assert_paid_upgrade_applicable(
  s public.billing_subscriptions, q public.billing_paid_upgrade_quotes,
  i public.billing_paid_upgrade_intents, action_at timestamptz
) returns void language plpgsql set search_path = '' as $$
begin
  if i.paid_handoff_hold_at is not null or i.applied_at is not null or i.abort_requested_at is not null or i.closed_unstarted_at is not null
     or i.proration_outcome is distinct from 'captured' or i.proration_payment_id is null
     or i.proration_outcome_at >= i.proration_expires_at or i.proration_partial_review_at is not null
     or i.mandate_authorization_verified_at is null or i.predecessor_pause_verified_at is null
     or s.provider_subscription_id is distinct from q.provider_subscription_id
     or s.paid_until is distinct from q.period_end or action_at >= q.period_end
     or s.plan_version is distinct from q.current_plan_version or s.amount_paise is distinct from q.current_amount_paise
     or s.currency is distinct from q.currency or s.cancel_requested_at is not null
     or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
     or not exists (
       select 1 from public.billing_subscription_payments p
       where p.subscription_id = s.id and p.payment_id = q.source_payment_id
         and p.provider_subscription_id = q.provider_subscription_id and p.amount_paise = q.current_amount_paise
         and p.period_start = q.period_start and p.period_end = q.period_end
     )
     or exists (select 1 from public.billing_mandate_replacements
       where subscription_id = s.id and activated_at is null and closed_at is null)
  then raise exception 'paid_upgrade_application_requires_review'; end if;
end $$;
