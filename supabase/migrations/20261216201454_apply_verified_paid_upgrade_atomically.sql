-- Retain the original invoice and cycle. The intent is the immutable audit
-- record for the one-time proration and resulting allowance increment.
alter table public.billing_paid_upgrade_intents
  add column retirement_attempt integer not null default 0,
  add column retirement_started_at timestamptz,
  add column retirement_claimed_at timestamptz,
  add column retirement_retry_at timestamptz,
  add column predecessor_provider_plan_id text,
  add column predecessor_provider_start_at timestamptz,
  add column predecessor_provider_ended_at timestamptz,
  add column applied_at timestamptz,
  add column applied_cycle_id uuid references public.ai_usage_cycles(id),
  add column applied_allowance_before bigint,
  add column applied_allowance_after bigint,
  add constraint paid_upgrade_retirement_sequence check (
    retirement_attempt between 0 and 5
    and ((retirement_attempt = 0) = (retirement_claimed_at is null))
    and ((retirement_attempt = 0) = (retirement_retry_at is null))
    and ((retirement_attempt = 0) = (retirement_started_at is null))
    and (retirement_claimed_at is null or
      (proration_outcome is not null and proration_outcome = 'captured'
       and abort_requested_at is null and retirement_started_at >= proration_verified_at
       and retirement_claimed_at >= retirement_started_at
       and retirement_retry_at > retirement_claimed_at))
  ),
  add constraint paid_upgrade_application_evidence check (
    (applied_at is null and applied_cycle_id is null and predecessor_provider_ended_at is null
     and predecessor_provider_plan_id is null and predecessor_provider_start_at is null
     and applied_allowance_before is null and applied_allowance_after is null)
    or (applied_at is not null and applied_cycle_id is not null and retirement_claimed_at is not null
        and predecessor_provider_ended_at is not null and predecessor_provider_plan_id is not null
        and predecessor_provider_start_at is not null and applied_at >= predecessor_provider_ended_at
        and applied_allowance_before is not null and applied_allowance_before >= 0
        and applied_allowance_after is not null and applied_allowance_after >= applied_allowance_before)
  );
drop index public.billing_one_open_paid_upgrade_per_subscription;
create unique index billing_one_open_paid_upgrade_per_subscription
  on public.billing_paid_upgrade_intents(subscription_id)
  where closed_unstarted_at is null and closed_aborted_at is null and applied_at is null;

create function public.assert_paid_upgrade_applicable(
  s public.billing_subscriptions, q public.billing_paid_upgrade_quotes,
  i public.billing_paid_upgrade_intents, action_at timestamptz
) returns void language plpgsql set search_path = '' as $$
begin
  if i.applied_at is not null or i.abort_requested_at is not null or i.closed_unstarted_at is not null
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
revoke all on function public.assert_paid_upgrade_applicable(
  public.billing_subscriptions,public.billing_paid_upgrade_quotes,public.billing_paid_upgrade_intents,timestamptz
) from public, anon, authenticated, service_role;

create function public.claim_paid_upgrade_retirement(p_quote uuid, p_brand text, p_owner text)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  action_at := clock_timestamp();
  perform public.assert_paid_upgrade_applicable(s,q,i,action_at);
  if s.provider_status not in ('active','paused') or s.cancelled_at is not null
     or q.period_end <= action_at + interval '1 minute'
     or not exists (select 1 from public.ai_trial_limits where brand_id = s.brand_id and enabled
       and access_mode = 'paid' and starts_at <= action_at and ends_at = q.period_end)
     or not exists (select 1 from public.ai_usage_cycles where brand_id = s.brand_id and subscription_id = s.id
       and cycle_kind = 'paid' and source_payment_id = q.source_payment_id
       and period_start = q.period_start and period_end = q.period_end) then
    raise exception 'paid_upgrade_retirement_ineligible';
  end if;
  if i.retirement_attempt >= 5 or action_at < i.retirement_retry_at then return null; end if;
  update public.billing_paid_upgrade_intents
    set retirement_attempt = retirement_attempt + 1, retirement_claimed_at = action_at,
        retirement_started_at = coalesce(retirement_started_at, action_at),
        retirement_retry_at = action_at + make_interval(secs => 60 * power(2,retirement_attempt))
    where quote_id = q.id returning * into i;
  return i.retirement_attempt;
end $$;

create function public.defer_paid_upgrade_retirement(
  p_quote uuid, p_brand text, p_owner text, p_attempt integer, p_retry_seconds integer
) returns void language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  if p_retry_seconds is null or p_retry_seconds < 60 then raise exception 'invalid_retirement_retry'; end if;
  update public.billing_paid_upgrade_intents i
    set retirement_retry_at = greatest(retirement_retry_at, clock_timestamp() + make_interval(secs => p_retry_seconds))
    from public.billing_paid_upgrade_quotes q
    where i.quote_id = p_quote and q.id = i.quote_id and i.subscription_id = s_id
      and q.owner_user_id = p_owner and i.retirement_attempt = p_attempt and i.applied_at is null;
end $$;

create function public.apply_verified_paid_upgrade(
  p_quote uuid, p_brand text, p_owner text, p_predecessor text, p_predecessor_plan text,
  p_predecessor_start timestamptz, p_predecessor_ended timestamptz,
  p_candidate text, p_charge_at timestamptz, p_payment text,
  p_features jsonb, p_calls integer, p_tokens integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  c public.ai_usage_cycles%rowtype;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  if p_predecessor is distinct from q.provider_subscription_id or p_candidate is distinct from i.provider_subscription_id
     or p_charge_at is distinct from q.period_end or p_payment is distinct from i.proration_payment_id then
    raise exception 'paid_upgrade_application_evidence_mismatch';
  end if;
  if i.applied_at is not null then
    if p_predecessor_plan is distinct from i.predecessor_provider_plan_id
       or p_predecessor_start is distinct from i.predecessor_provider_start_at
       or p_predecessor_ended is distinct from i.predecessor_provider_ended_at then
      raise exception 'paid_upgrade_application_evidence_mismatch';
    end if;
    return i;
  end if;
  if i.retirement_claimed_at is null
     or p_predecessor_plan is distinct from s.provider_plan_id
     or p_predecessor_start is null or p_predecessor_start is distinct from coalesce(s.provider_start_at,s.trial_ends_at)
     or p_predecessor_ended is null or p_predecessor_ended < date_trunc('second',i.retirement_started_at)
     or p_predecessor_ended >= q.period_end or p_predecessor_ended > clock_timestamp()
     or s.provider_status not in ('active','paused','cancelled') then
    raise exception 'paid_upgrade_application_evidence_mismatch';
  end if;
  if jsonb_typeof(p_features) is distinct from 'array' or not (s.features <@ p_features)
     or not (p_features <@ '["widget","whatsapp","instagram"]'::jsonb)
     or p_calls is null or not (p_calls between 1 and 1000)
     or p_tokens is null or not (p_tokens between 1 and 100000) then
    raise exception 'paid_upgrade_catalog_snapshot_invalid';
  end if;
  -- Daily reservations acquire their limit before touching the usage cycle.
  perform 1 from public.ai_trial_limits where brand_id = s.brand_id and enabled and access_mode = 'paid'
    and starts_at <= clock_timestamp() and ends_at = q.period_end for update;
  if not found then raise exception 'paid_upgrade_current_limits_missing'; end if;
  select * into strict c from public.ai_usage_cycles where brand_id = s.brand_id and subscription_id = s.id
    and cycle_kind = 'paid' and source_payment_id = q.source_payment_id
    and period_start = q.period_start and period_end = q.period_end for update;
  action_at := clock_timestamp();
  perform public.assert_paid_upgrade_applicable(s,q,i,action_at);
  update public.billing_subscriptions set
    provider_subscription_id = i.provider_subscription_id, provider_plan_id = i.target_provider_plan_id,
    provider_start_at = q.period_end, provider_status = 'authenticated', last_checked_at = action_at,
    plan_version = q.target_plan_version, amount_paise = q.target_amount_paise,
    features = p_features, max_calls_per_day = p_calls, max_tokens_per_day = p_tokens, cancelled_at = null
    where id = s.id;
  update public.ai_trial_limits set max_calls_per_day = p_calls, max_tokens_per_day = p_tokens where brand_id = s.brand_id;
  update public.ai_usage_cycles set included_allowance = included_allowance + q.included_token_increment where id = c.id;
  update public.billing_paid_upgrade_intents set
    predecessor_provider_plan_id = p_predecessor_plan, predecessor_provider_start_at = p_predecessor_start,
    predecessor_provider_ended_at = p_predecessor_ended,
    applied_at = action_at, applied_cycle_id = c.id, applied_allowance_before = c.included_allowance,
    applied_allowance_after = c.included_allowance + q.included_token_increment
    where quote_id = q.id returning * into i;
  return i;
end $$;

revoke all on function
  public.claim_paid_upgrade_retirement(uuid,text,text),
  public.defer_paid_upgrade_retirement(uuid,text,text,integer,integer),
  public.apply_verified_paid_upgrade(uuid,text,text,text,text,timestamptz,timestamptz,text,timestamptz,text,jsonb,integer,integer)
from public, anon, authenticated;
grant execute on function
  public.claim_paid_upgrade_retirement(uuid,text,text),
  public.defer_paid_upgrade_retirement(uuid,text,text,integer,integer),
  public.apply_verified_paid_upgrade(uuid,text,text,text,text,timestamptz,timestamptz,text,timestamptz,text,jsonb,integer,integer)
to service_role;

-- A verified application ends this quote's fence.
create or replace function public.fence_mandate_replacement_from_paid_upgrade()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions where id = new.subscription_id for update;
  if exists (select 1 from public.billing_paid_upgrade_intents
    where subscription_id = new.subscription_id and closed_unstarted_at is null and closed_aborted_at is null and applied_at is null) then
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
    where subscription_id = s.id and closed_unstarted_at is null and closed_aborted_at is null and applied_at is null) then
    raise exception 'paid_upgrade_already_in_progress';
  end if;
  insert into public.billing_paid_upgrade_intents (
    quote_id, subscription_id, target_provider_plan_id, consent_version, confirmed_at
  ) values (q.id, s.id, p_target_provider_plan, p_consent_version, action_at) returning * into intent;
  return intent;
end $$;
