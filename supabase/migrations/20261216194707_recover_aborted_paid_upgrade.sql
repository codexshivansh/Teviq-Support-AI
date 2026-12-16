-- Keep the parent fence until the replacement is closed and the predecessor is safe.
alter table public.billing_paid_upgrade_intents
  add column abort_requested_at timestamptz,
  add column abort_candidate_closed_at timestamptz,
  add column abort_resume_attempt integer not null default 0,
  add column abort_resume_claimed_at timestamptz,
  add column abort_resume_retry_at timestamptz,
  add column closed_aborted_at timestamptz,
  add column abort_predecessor_outcome text,
  add constraint paid_upgrade_abort_evidence_order check (
    (abort_requested_at is null or abort_requested_at >= confirmed_at)
    and (abort_candidate_closed_at is null or
      (abort_requested_at is not null and provider_bound_at is not null
       and abort_candidate_closed_at >= greatest(abort_requested_at, provider_bound_at)))
    and (abort_resume_attempt between 0 and 5)
    and ((abort_resume_attempt = 0) = (abort_resume_claimed_at is null))
    and (abort_resume_claimed_at is null or
      (abort_candidate_closed_at is not null and predecessor_pause_verified_at is not null
       and abort_resume_claimed_at >= greatest(abort_candidate_closed_at, predecessor_pause_verified_at)))
    and (abort_resume_retry_at is null or
      (abort_resume_claimed_at is not null and abort_resume_retry_at > abort_resume_claimed_at))
    and ((closed_aborted_at is null) = (abort_predecessor_outcome is null))
    and (closed_aborted_at is null or
      (abort_candidate_closed_at is not null and closed_aborted_at >= abort_candidate_closed_at
       and abort_predecessor_outcome in ('active', 'cancelled')))
  );
drop index public.billing_one_open_paid_upgrade_per_subscription;
create unique index billing_one_open_paid_upgrade_per_subscription
  on public.billing_paid_upgrade_intents(subscription_id)
  where closed_unstarted_at is null and closed_aborted_at is null;

create or replace function public.fence_mandate_replacement_from_paid_upgrade()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions where id = new.subscription_id for update;
  if exists (select 1 from public.billing_paid_upgrade_intents
    where subscription_id = new.subscription_id and closed_unstarted_at is null and closed_aborted_at is null) then
    raise exception 'paid_upgrade_already_in_progress';
  end if;
  return new;
end $$;

create or replace function public.confirm_paid_upgrade_quote(
  p_quote uuid, p_brand text, p_owner text, p_target_provider_plan text,
  p_consent_version text, p_total_paise integer, p_currency text,
  p_tax_policy_version text, p_tax_basis_points integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  if p_consent_version is distinct from 'paid-upgrade-v1'
     or p_total_paise is distinct from q.total_paise or p_currency is distinct from q.currency
     or p_tax_policy_version is distinct from q.tax_policy_version
     or p_tax_basis_points is distinct from q.tax_basis_points
     or coalesce(p_target_provider_plan, '') !~ '^plan_[A-Za-z0-9]+$'
     or p_target_provider_plan = s.provider_plan_id then
    raise exception 'paid_upgrade_consent_mismatch';
  end if;

  select * into intent from public.billing_paid_upgrade_intents where quote_id = q.id;
  if found then
    if intent.target_provider_plan_id is distinct from p_target_provider_plan then
      raise exception 'paid_upgrade_consent_mismatch';
    end if;
    return intent;
  end if;
  action_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, action_at);
  if exists (select 1 from public.billing_paid_upgrade_intents
    where subscription_id = s.id and closed_unstarted_at is null and closed_aborted_at is null) then
    raise exception 'paid_upgrade_already_in_progress';
  end if;
  insert into public.billing_paid_upgrade_intents (
    quote_id, subscription_id, target_provider_plan_id, consent_version, confirmed_at
  ) values (q.id, s.id, p_target_provider_plan, p_consent_version, action_at) returning * into intent;
  return intent;
end $$;

create or replace function public.assert_current_paid_upgrade_quote(
  s public.billing_subscriptions, q public.billing_paid_upgrade_quotes, action_at timestamptz
) returns void language plpgsql set search_path = '' as $$
begin
  if action_at < q.quoted_at or action_at >= q.expires_at
     or s.id is distinct from q.subscription_id or s.owner_user_id is distinct from q.owner_user_id
     or s.paid_until is distinct from q.period_end
     or s.provider_subscription_id is distinct from q.provider_subscription_id
     or (s.provider_status is distinct from 'active'
       and not (s.provider_status = 'paused' and exists (
         select 1 from public.billing_paid_upgrade_intents
         where quote_id = q.id and predecessor_pause_verified_at is not null)))
     or s.plan_version is distinct from q.current_plan_version
     or s.amount_paise is distinct from q.current_amount_paise or s.currency is distinct from q.currency
     or s.cancel_requested_at is not null or s.cancelled_at is not null
     or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
     or not exists (select 1 from public.billing_subscription_payments
       where payment_id = q.source_payment_id and subscription_id = s.id
         and provider_subscription_id = q.provider_subscription_id
         and amount_paise = q.current_amount_paise and period_start = q.period_start and period_end = q.period_end)
     or exists (select 1 from public.billing_paid_upgrade_intents
       where quote_id = q.id and (abort_requested_at is not null or closed_unstarted_at is not null))
     or exists (select 1 from public.billing_mandate_replacements
       where subscription_id = s.id and activated_at is null and closed_at is null) then
    raise exception 'paid_upgrade_quote_stale';
  end if;
end $$;

create function public.request_paid_upgrade_abort(p_quote uuid, p_brand text, p_owner text)
returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  intent public.billing_paid_upgrade_intents%rowtype;
  requested timestamptz;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select i.* into strict intent from public.billing_paid_upgrade_intents i
    join public.billing_paid_upgrade_quotes q on q.id = i.quote_id
    where i.quote_id = p_quote and i.subscription_id = s_id and q.owner_user_id = p_owner;
  if intent.abort_requested_at is not null or intent.closed_unstarted_at is not null then return intent; end if;
  requested := clock_timestamp();
  update public.billing_paid_upgrade_intents
    set abort_requested_at = requested,
        closed_unstarted_at = case when provider_create_claimed_at is null then requested end
    where quote_id = p_quote returning * into intent;
  return intent;
end $$;

create function public.record_paid_upgrade_candidate_closed(
  p_quote uuid, p_brand text, p_owner text, p_candidate text, p_status text, p_paid_count integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  intent public.billing_paid_upgrade_intents%rowtype;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select i.* into strict intent from public.billing_paid_upgrade_intents i
    join public.billing_paid_upgrade_quotes q on q.id = i.quote_id
    where i.quote_id = p_quote and i.subscription_id = s_id and q.owner_user_id = p_owner;
  if intent.abort_requested_at is null or intent.provider_bound_at is null
     or p_candidate is distinct from intent.provider_subscription_id
     or coalesce(p_status, '') not in ('cancelled','expired') or p_paid_count is distinct from 0 then
    raise exception 'paid_upgrade_candidate_closure_unverified';
  end if;
  if intent.abort_candidate_closed_at is not null then return intent; end if;
  update public.billing_paid_upgrade_intents set abort_candidate_closed_at = clock_timestamp()
    where quote_id = p_quote returning * into intent;
  return intent;
end $$;

create function public.claim_paid_upgrade_predecessor_resume(p_quote uuid, p_brand text, p_owner text)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict intent from public.billing_paid_upgrade_intents where quote_id = p_quote;
  action_at := clock_timestamp();
  if intent.abort_candidate_closed_at is null or intent.predecessor_pause_verified_at is null
     or intent.closed_aborted_at is not null or intent.abort_resume_attempt >= 5
     or q.period_end <= action_at + interval '1 minute'
     or s.provider_subscription_id is distinct from q.provider_subscription_id
     or s.paid_until is distinct from q.period_end or s.plan_version is distinct from q.current_plan_version
     or s.amount_paise is distinct from q.current_amount_paise or s.currency is distinct from q.currency
     or s.provider_status not in ('active','paused')
     or s.cancel_requested_at is not null or s.cancelled_at is not null
     or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required then
    raise exception 'paid_upgrade_predecessor_resume_ineligible';
  end if;
  if intent.abort_resume_attempt > 0 and
     (intent.abort_resume_retry_at is null or action_at < intent.abort_resume_retry_at) then
    return null;
  end if;
  update public.billing_paid_upgrade_intents
    set abort_resume_claimed_at = action_at, abort_resume_attempt = abort_resume_attempt + 1,
        abort_resume_retry_at = null
    where quote_id = p_quote returning abort_resume_attempt into intent.abort_resume_attempt;
  return intent.abort_resume_attempt;
end $$;

create function public.defer_paid_upgrade_predecessor_resume(
  p_quote uuid, p_brand text, p_owner text, p_attempt integer, p_retry_seconds integer
) returns void language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  if p_retry_seconds is null or p_retry_seconds < 60 then raise exception 'invalid_resume_retry'; end if;
  update public.billing_paid_upgrade_intents i
    set abort_resume_retry_at = clock_timestamp() + make_interval(secs => p_retry_seconds)
    from public.billing_paid_upgrade_quotes q
    where i.quote_id = p_quote and q.id = i.quote_id and i.subscription_id = s_id
      and q.owner_user_id = p_owner and i.abort_candidate_closed_at is not null
      and i.abort_resume_attempt = p_attempt and i.abort_resume_claimed_at is not null
      and i.abort_resume_retry_at is null and i.closed_aborted_at is null;
end $$;

create function public.finish_paid_upgrade_abort(
  p_quote uuid, p_brand text, p_owner text, p_predecessor text, p_status text,
  p_charge_at timestamptz, p_period_start timestamptz, p_period_end timestamptz
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
  verified_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict intent from public.billing_paid_upgrade_intents where quote_id = p_quote;
  if intent.closed_aborted_at is not null then return intent; end if;
  if intent.abort_candidate_closed_at is null or p_predecessor is distinct from q.provider_subscription_id
     or p_predecessor is distinct from s.provider_subscription_id then
    raise exception 'paid_upgrade_abort_predecessor_unverified';
  end if;
  verified_at := clock_timestamp();
  if p_status = 'active' then
    if s.cancel_requested_at is not null or s.cancelled_at is not null
       or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
       or s.provider_status not in ('active','paused')
       or s.paid_until is distinct from q.period_end or s.plan_version is distinct from q.current_plan_version
       or s.amount_paise is distinct from q.current_amount_paise or s.currency is distinct from q.currency
       or p_charge_at is distinct from q.period_end or p_period_start is distinct from q.period_start
       or p_period_end is distinct from q.period_end or p_charge_at <= verified_at
       or (intent.predecessor_pause_claimed_at is not null and
         (intent.predecessor_pause_verified_at is null or intent.abort_resume_attempt = 0)) then
      raise exception 'paid_upgrade_abort_predecessor_unverified';
    end if;
    update public.billing_subscriptions set provider_status = 'active', last_checked_at = verified_at where id = s.id;
  elsif p_status = 'cancelled' then
    if s.cancel_requested_at is null or s.cancelled_at is null or s.provider_status <> 'cancelled'
       or p_charge_at is not null then
      raise exception 'paid_upgrade_abort_predecessor_unverified';
    end if;
  else
    raise exception 'paid_upgrade_abort_predecessor_unverified';
  end if;
  update public.billing_paid_upgrade_intents
    set closed_aborted_at = verified_at, abort_predecessor_outcome = p_status, abort_resume_retry_at = null
    where quote_id = p_quote returning * into intent;
  return intent;
end $$;

revoke all on function
  public.request_paid_upgrade_abort(uuid,text,text),
  public.record_paid_upgrade_candidate_closed(uuid,text,text,text,text,integer),
  public.claim_paid_upgrade_predecessor_resume(uuid,text,text),
  public.defer_paid_upgrade_predecessor_resume(uuid,text,text,integer,integer),
  public.finish_paid_upgrade_abort(uuid,text,text,text,text,timestamptz,timestamptz,timestamptz)
from public, anon, authenticated;
grant execute on function
  public.request_paid_upgrade_abort(uuid,text,text),
  public.record_paid_upgrade_candidate_closed(uuid,text,text,text,text,integer),
  public.claim_paid_upgrade_predecessor_resume(uuid,text,text),
  public.defer_paid_upgrade_predecessor_resume(uuid,text,text,integer,integer),
  public.finish_paid_upgrade_abort(uuid,text,text,text,text,timestamptz,timestamptz,timestamptz)
to service_role;
