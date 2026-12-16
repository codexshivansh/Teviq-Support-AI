-- Record the provider hold before a replacement can become chargeable.
alter table public.billing_paid_upgrade_intents
  add column predecessor_pause_claimed_at timestamptz,
  add column predecessor_pause_verified_at timestamptz,
  add constraint paid_upgrade_predecessor_hold_order check (
    (predecessor_pause_claimed_at is null or
      (provider_bound_at is not null and predecessor_pause_claimed_at >= provider_bound_at))
    and (predecessor_pause_verified_at is null or
      (predecessor_pause_claimed_at is not null and predecessor_pause_verified_at >= predecessor_pause_claimed_at))
    and (mandate_authorization_verified_at is null or
      (predecessor_pause_verified_at is not null and mandate_authorization_verified_at >= predecessor_pause_verified_at))
  );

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
     or exists (select 1 from public.billing_mandate_replacements
       where subscription_id = s.id and activated_at is null and closed_at is null) then
    raise exception 'paid_upgrade_quote_stale';
  end if;
end $$;

create function public.claim_paid_upgrade_predecessor_pause(p_quote uuid, p_brand text, p_owner text)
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
  action_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, action_at);
  update public.billing_paid_upgrade_intents set predecessor_pause_claimed_at = action_at
    where quote_id = q.id;
  return 'claimed';
end $$;

-- Evidence may arrive after the quote deadline. Preserve the observed hold
-- for recovery, while the expired quote remains ineligible for authorization.
create function public.record_paid_upgrade_predecessor_pause(
  p_quote uuid, p_brand text, p_owner text, p_provider text, p_provider_plan text,
  p_status text, p_period_start timestamptz, p_period_end timestamptz,
  p_next_charge timestamptz, p_source_payment text
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict intent from public.billing_paid_upgrade_intents where quote_id = q.id;
  if intent.predecessor_pause_claimed_at is null or intent.closed_unstarted_at is not null
     or p_provider is distinct from q.provider_subscription_id
     or p_provider is distinct from s.provider_subscription_id
     or p_provider_plan is distinct from s.provider_plan_id
     or p_status is distinct from 'paused' or p_next_charge is not null
     or p_period_start is distinct from q.period_start or p_period_end is distinct from q.period_end
     or s.paid_until is distinct from q.period_end or p_source_payment is distinct from q.source_payment_id then
    raise exception 'paid_upgrade_predecessor_pause_evidence_mismatch';
  end if;
  if intent.predecessor_pause_verified_at is not null then return intent; end if;
  update public.billing_paid_upgrade_intents set predecessor_pause_verified_at = clock_timestamp()
    where quote_id = q.id returning * into intent;
  return intent;
end $$;

revoke all on function
  public.claim_paid_upgrade_predecessor_pause(uuid,text,text),
  public.record_paid_upgrade_predecessor_pause(uuid,text,text,text,text,text,timestamptz,timestamptz,timestamptz,text)
from public, anon, authenticated;
grant execute on function
  public.claim_paid_upgrade_predecessor_pause(uuid,text,text),
  public.record_paid_upgrade_predecessor_pause(uuid,text,text,text,text,text,timestamptz,timestamptz,timestamptz,text)
to service_role;
