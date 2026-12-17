alter table public.ai_wallet_auto_topup_registrations
  add column provider_cancelled_at timestamptz,
  add column cancellation_verified_at timestamptz,
  add constraint wallet_registration_cancellation_consistent check (
    (provider_cancelled_at is null and cancellation_verified_at is null)
    or (provider_cancelled_at is not null and cancellation_verified_at is not null
      and provider_invoice_id is not null and provider_cancelled_at >= created_at
      and cancellation_verified_at >= provider_cancelled_at)
  );

-- Provider cancellation is recorded only for an exact bound checkout that
-- local consent already disabled before authorization was recorded.
create function public.record_wallet_auto_topup_registration_cancellation(
  p_id uuid, p_brand text, p_owner text, p_invoice text, p_order text, p_customer text, p_cancelled_at timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  c public.ai_wallet_auto_topup_consents%rowtype;
  r public.ai_wallet_auto_topup_registrations%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict c from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner;
  select * into strict r from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if c.disabled_at is null or c.verified_at is not null then return 'not_applicable'; end if;
  observed_at := clock_timestamp();
  if p_invoice is null or p_order is null or p_customer is null
    or p_invoice is distinct from r.provider_invoice_id or p_order is distinct from r.provider_order_id
    or p_customer is distinct from r.provider_customer_id or p_cancelled_at is null or not isfinite(p_cancelled_at)
    or p_cancelled_at < r.created_at or p_cancelled_at > observed_at then
    raise exception 'wallet_mandate_cancellation_evidence_mismatch';
  end if;
  if r.provider_cancelled_at is not null then
    if r.provider_cancelled_at is distinct from p_cancelled_at then raise exception 'wallet_mandate_cancellation_conflict'; end if;
    return 'already_closed';
  end if;
  update public.ai_wallet_auto_topup_registrations set
    provider_cancelled_at = p_cancelled_at, cancellation_verified_at = observed_at
    where consent_id = p_id;
  return 'closed';
end $$;

revoke all on function public.record_wallet_auto_topup_registration_cancellation(uuid,text,text,text,text,text,timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_wallet_auto_topup_registration_cancellation(uuid,text,text,text,text,text,timestamptz)
  to service_role;

create or replace function public.claim_wallet_auto_topup_registration(
  p_id uuid, p_brand text, p_owner text, p_threshold bigint, p_net bigint, p_tax_policy text,
  p_tax_bps integer, p_total bigint, p_cycle_cap bigint, p_consent text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  c public.ai_wallet_auto_topup_consents%rowtype;
  action_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner for update;
  action_at := date_trunc('second', clock_timestamp());
  if s.currency is distinct from 'INR' or s.review_required or s.renewal_charge_review_required
    or s.subscription_refund_review_required or s.paid_until is null or s.paid_until <= clock_timestamp()
    or not exists (
      select 1 from public.ai_usage_cycles u join public.billing_subscription_payments p
        on p.payment_id = u.source_payment_id and p.subscription_id = s.id
        and p.period_start = u.period_start and p.period_end = u.period_end
      where u.subscription_id = s.id and u.brand_id = p_brand and u.cycle_kind = 'paid'
        and u.period_start <= action_at and u.period_end = s.paid_until
    ) then return 'paid_cycle_required'; end if;
  if p_cycle_cap < p_total then raise exception 'wallet_auto_topup_cap_below_recharge'; end if;

  -- An earlier disabled or uncertain registration can still be payable at
  -- the provider until its checkout deadline.
  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.currency = s.currency and old.id is distinct from p_id
      and old.disabled_at is not null and old.verified_at is null
      and r.provider_cancelled_at is null and r.checkout_expires_at > clock_timestamp()
  ) then return 'earlier_registration_unresolved'; end if;

  perform public.record_wallet_auto_topup_consent(p_id,p_brand,p_owner,'INR',p_threshold,p_net,p_tax_policy,p_tax_bps,
    p_total,p_cycle_cap,p_consent);
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and brand_id = p_brand;
  if c.disabled_at is not null or c.verified_at is not null then return 'closed'; end if;
  insert into public.ai_wallet_auto_topup_registrations(consent_id,created_at,checkout_expires_at,mandate_expires_at)
    values(p_id,action_at,action_at+interval '1 hour',action_at+interval '90 days') on conflict(consent_id) do nothing;
  return case when found then 'claimed' else 'already_claimed' end;
end $$;
