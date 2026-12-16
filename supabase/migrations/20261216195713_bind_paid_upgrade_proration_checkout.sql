-- A confirmed quote may open one cancellable provider checkout. Its payment
-- evidence stays separate from recurring invoices, entitlement and tokens.
alter table public.billing_paid_upgrade_intents
  add column proration_payment_consent text,
  add column proration_claimed_at timestamptz,
  add column proration_expires_at timestamptz,
  add column proration_link_id text unique,
  add column proration_provider_created_at timestamptz,
  add column proration_bound_at timestamptz,
  add column proration_outcome text,
  add column proration_outcome_at timestamptz,
  add column proration_verified_at timestamptz,
  add column proration_payment_id text unique,
  add column proration_order_id text unique,
  add column proration_payment_created_at timestamptz,
  add constraint paid_upgrade_proration_claim_order check (
    (proration_claimed_at is null and proration_payment_consent is null and proration_expires_at is null)
    or (proration_claimed_at is not null and proration_payment_consent is not null
        and proration_payment_consent = 'paid-upgrade-payment-v1'
        and mandate_authorization_verified_at is not null and proration_claimed_at >= mandate_authorization_verified_at
        and proration_expires_at is not null and proration_expires_at > proration_claimed_at)
  ),
  add constraint paid_upgrade_proration_binding check (
    (proration_link_id is null and proration_provider_created_at is null and proration_bound_at is null)
    or (proration_link_id is not null and proration_link_id ~ '^plink_[A-Za-z0-9]+$'
        and proration_claimed_at is not null and proration_provider_created_at is not null
        and proration_bound_at is not null and proration_bound_at >= proration_claimed_at)
  ),
  add constraint paid_upgrade_proration_outcome_evidence check (
    (proration_outcome is null and proration_outcome_at is null and proration_verified_at is null
     and proration_payment_id is null and proration_order_id is null and proration_payment_created_at is null)
    or (proration_outcome is not null and proration_bound_at is not null
        and proration_outcome_at is not null and proration_verified_at is not null
        and proration_verified_at >= greatest(proration_bound_at, proration_outcome_at)
        and ( (proration_outcome in ('cancelled','expired') and abort_requested_at is not null
               and proration_payment_id is null and proration_order_id is null and proration_payment_created_at is null)
           or (proration_outcome = 'captured' and proration_payment_id is not null and proration_order_id is not null
               and proration_payment_created_at is not null and proration_payment_id ~ '^pay_[A-Za-z0-9]+$'
               and proration_order_id ~ '^order_[A-Za-z0-9]+$'
               and proration_payment_created_at between proration_provider_created_at and proration_outcome_at)))
  ),
  add constraint paid_upgrade_abort_requires_unpaid_checkout check (
    abort_candidate_closed_at is null or proration_claimed_at is null
    or (proration_outcome is not null and proration_outcome in ('cancelled','expired')
        and abort_candidate_closed_at >= proration_verified_at)
  );

create function public.claim_paid_upgrade_proration(
  p_quote uuid, p_brand text, p_owner text, p_consent text, p_total integer, p_currency text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  action_at timestamptz;
  cutoff timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  if p_consent is distinct from 'paid-upgrade-payment-v1' or p_total is distinct from q.total_paise
     or p_currency is distinct from q.currency then raise exception 'paid_upgrade_proration_consent_mismatch'; end if;
  if i.abort_requested_at is not null or i.closed_unstarted_at is not null or i.closed_aborted_at is not null
     or i.mandate_authorization_verified_at is null then raise exception 'paid_upgrade_payment_ineligible'; end if;
  if i.proration_claimed_at is not null then return jsonb_build_object('claimed', false, 'intent', to_jsonb(i)); end if;
  action_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, action_at);
  -- Razorpay rejects less than 15 minutes. Allow dispatch time and preserve
  -- runway for the original mandate's bounded resume retries before renewal.
  cutoff := date_trunc('second', action_at) + interval '16 minutes';
  if q.total_paise < 100 or cutoff > q.period_end - interval '20 minutes' then
    raise exception 'paid_upgrade_payment_window_unavailable';
  end if;
  update public.billing_paid_upgrade_intents
    set proration_payment_consent = p_consent, proration_claimed_at = action_at, proration_expires_at = cutoff
    where quote_id = q.id returning * into i;
  return jsonb_build_object('claimed', true, 'intent', to_jsonb(i));
end $$;

create function public.bind_paid_upgrade_proration(
  p_quote uuid, p_brand text, p_owner text, p_link text, p_reference text, p_amount integer, p_currency text,
  p_expires timestamptz, p_created timestamptz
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
  if i.proration_claimed_at is null or coalesce(p_link,'') !~ '^plink_[A-Za-z0-9]+$'
     or p_reference is distinct from ('tu_' || replace(q.id::text,'-',''))
     or p_amount is distinct from q.total_paise or p_currency is distinct from q.currency
     or p_expires is distinct from i.proration_expires_at
     or p_created is null or p_created is distinct from date_trunc('second',p_created)
     or p_created < date_trunc('second',i.proration_claimed_at)
     or p_created >= p_expires or p_created > clock_timestamp() then
    raise exception 'paid_upgrade_payment_link_mismatch';
  end if;
  if i.proration_link_id is not null then
    if i.proration_link_id is distinct from p_link or i.proration_provider_created_at is distinct from p_created then
      raise exception 'paid_upgrade_payment_link_conflict';
    end if;
    return i;
  end if;
  update public.billing_paid_upgrade_intents
    set proration_link_id = p_link, proration_provider_created_at = p_created, proration_bound_at = clock_timestamp()
    where quote_id = q.id returning * into i;
  return i;
end $$;

create function public.record_paid_upgrade_proration_closed(
  p_quote uuid, p_brand text, p_owner text, p_link text, p_status text, p_paid integer, p_terminal_at timestamptz
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  i public.billing_paid_upgrade_intents%rowtype;
  verified_at timestamptz;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select a.* into strict i from public.billing_paid_upgrade_intents a
    join public.billing_paid_upgrade_quotes q on q.id = a.quote_id
    where a.quote_id = p_quote and a.subscription_id = s_id and q.owner_user_id = p_owner;
  verified_at := clock_timestamp();
  if i.abort_requested_at is null or i.proration_bound_at is null
     or p_link is distinct from i.proration_link_id or coalesce(p_status,'') not in ('cancelled','expired')
     or p_paid is distinct from 0 or p_terminal_at is null or p_terminal_at < i.proration_provider_created_at
     or p_terminal_at > verified_at or (p_status = 'expired' and p_terminal_at < i.proration_expires_at)
     or i.proration_outcome = 'captured' then raise exception 'paid_upgrade_proration_closure_unverified'; end if;
  if i.proration_outcome is not null then
    if i.proration_outcome is distinct from p_status or i.proration_outcome_at is distinct from p_terminal_at then
      raise exception 'paid_upgrade_proration_closure_conflict';
    end if;
    return i;
  end if;
  update public.billing_paid_upgrade_intents
    set proration_outcome = p_status, proration_outcome_at = p_terminal_at, proration_verified_at = verified_at
    where quote_id = p_quote returning * into i;
  return i;
end $$;

-- Record exact verified money even if a user requested abort or the provider
-- posted it after the deadline. A separate activation/review transaction
-- will decide the outcome based on consent, timing, and both live mandates.
create function public.record_paid_upgrade_proration_capture(
  p_quote uuid, p_brand text, p_owner text, p_link text, p_payment text, p_order text,
  p_amount integer, p_currency text, p_created timestamptz, p_payment_updated timestamptz
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s_id uuid;
  q public.billing_paid_upgrade_quotes%rowtype;
  i public.billing_paid_upgrade_intents%rowtype;
  verified_at timestamptz;
begin
  select id into strict s_id from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s_id and owner_user_id = p_owner;
  select * into strict i from public.billing_paid_upgrade_intents where quote_id = q.id;
  verified_at := clock_timestamp();
  if i.proration_bound_at is null or p_link is distinct from i.proration_link_id
     or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$' or coalesce(p_order,'') !~ '^order_[A-Za-z0-9]+$'
     or p_amount is distinct from q.total_paise or p_currency is distinct from q.currency
     or p_created is null or p_payment_updated is null or p_created < i.proration_provider_created_at
     or p_created > p_payment_updated or p_payment_updated > verified_at then
    raise exception 'paid_upgrade_proration_capture_unverified';
  end if;
  if i.proration_outcome is not null then
    if i.proration_outcome is distinct from 'captured' or i.proration_payment_id is distinct from p_payment
       or i.proration_order_id is distinct from p_order or i.proration_payment_created_at is distinct from p_created then
      raise exception 'paid_upgrade_proration_capture_conflict';
    end if;
    return i;
  end if;
  update public.billing_paid_upgrade_intents
    set proration_outcome = 'captured', proration_outcome_at = p_payment_updated, proration_verified_at = verified_at,
        proration_payment_id = p_payment, proration_order_id = p_order, proration_payment_created_at = p_created
    where quote_id = q.id returning * into i;
  return i;
end $$;

revoke all on function
  public.claim_paid_upgrade_proration(uuid,text,text,text,integer,text),
  public.bind_paid_upgrade_proration(uuid,text,text,text,text,integer,text,timestamptz,timestamptz),
  public.record_paid_upgrade_proration_closed(uuid,text,text,text,text,integer,timestamptz),
  public.record_paid_upgrade_proration_capture(uuid,text,text,text,text,text,integer,text,timestamptz,timestamptz)
from public, anon, authenticated;
grant execute on function
  public.claim_paid_upgrade_proration(uuid,text,text,text,integer,text),
  public.bind_paid_upgrade_proration(uuid,text,text,text,text,integer,text,timestamptz,timestamptz),
  public.record_paid_upgrade_proration_closed(uuid,text,text,text,text,integer,timestamptz),
  public.record_paid_upgrade_proration_capture(uuid,text,text,text,text,text,integer,text,timestamptz,timestamptz)
to service_role;

-- Reject new holds near renewal before any provider pause can be dispatched.
create or replace function public.claim_paid_upgrade_predecessor_pause(p_quote uuid, p_brand text, p_owner text)
returns text language plpgsql security definer set search_path = '' as $$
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
  select * into strict intent from public.billing_paid_upgrade_intents where quote_id = q.id;
  if intent.predecessor_pause_claimed_at is not null then return 'already_claimed'; end if;
  if intent.closed_unstarted_at is not null or intent.provider_bound_at is null or s.provider_status <> 'active' then
    raise exception 'paid_upgrade_predecessor_pause_ineligible';
  end if;
  if q.total_paise < 100 or date_trunc('second',q.expires_at) + interval '36 minutes' > q.period_end then
    raise exception 'paid_upgrade_payment_window_unavailable';
  end if;
  action_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, action_at);
  update public.billing_paid_upgrade_intents set predecessor_pause_claimed_at = action_at
    where quote_id = q.id;
  return 'claimed';
end $$;

create or replace function public.request_paid_upgrade_abort(p_quote uuid, p_brand text, p_owner text)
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
  if intent.proration_outcome = 'captured' then raise exception 'paid_upgrade_proration_already_captured'; end if;
  if intent.abort_requested_at is not null or intent.closed_unstarted_at is not null then return intent; end if;
  requested := clock_timestamp();
  update public.billing_paid_upgrade_intents
    set abort_requested_at = requested,
        closed_unstarted_at = case when provider_create_claimed_at is null then requested end
    where quote_id = p_quote returning * into intent;
  return intent;
end $$;
