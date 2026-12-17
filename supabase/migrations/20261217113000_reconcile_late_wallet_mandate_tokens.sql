alter table public.ai_wallet_auto_topup_registrations
  add column late_token_id text unique check (late_token_id ~ '^token_[A-Za-z0-9]+$'),
  add column late_revocation_requested_at timestamptz,
  add column late_token_closed_at timestamptz,
  add column late_token_terminal_status text check (late_token_terminal_status in ('cancelled', 'rejected')),
  add constraint wallet_late_token_evidence check (
    (late_token_id is null or late_payment_id is not null)
    and (late_revocation_requested_at is null or late_token_id is not null)
    and ((late_token_closed_at is null) = (late_token_terminal_status is null))
    and (late_token_closed_at is null or late_token_id is not null)
  );

-- Reconcile an already quarantined payment. This routine cannot authorize
-- the consent or modify the wallet, a subscription, or the provider payment.
create function public.reconcile_late_wallet_mandate(
  p_id uuid, p_brand text, p_owner text, p_order text, p_customer text,
  p_payment text, p_token text, p_provider_status text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  consent public.ai_wallet_auto_topup_consents%rowtype;
  registration public.ai_wallet_auto_topup_registrations%rowtype;
  observed_at timestamptz;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict consent from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict registration from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if registration.checkout_kind <> 'standard_checkout' or consent.verified_at is not null
    or registration.late_payment_id is null or p_payment is distinct from registration.late_payment_id
    or p_order is distinct from registration.provider_order_id or p_customer is distinct from registration.provider_customer_id
    or coalesce(p_token,'') !~ '^token_[A-Za-z0-9]+$'
    or (registration.late_token_id is not null and registration.late_token_id is distinct from p_token)
    or coalesce(p_provider_status,'') not in ('initiated','confirmed','paused','cancellation_initiated','cancelled','rejected')
    or exists (select 1 from public.ai_wallet_auto_topup_consents where provider_token_id = p_token) then
    raise exception 'wallet_late_mandate_evidence_mismatch';
  end if;
  if registration.late_token_closed_at is not null then return 'closed'; end if;

  observed_at := clock_timestamp();
  if p_provider_status in ('cancelled','rejected') then
    update public.ai_wallet_auto_topup_registrations set late_token_id = p_token,
      late_token_closed_at = observed_at, late_token_terminal_status = p_provider_status where consent_id = p_id;
    update public.ai_wallet_auto_topup_consents set disabled_at = observed_at, disabled_by = 'system:late-wallet-mandate'
      where id = p_id and disabled_at is null;
    return 'closed';
  end if;
  if registration.late_revocation_requested_at > observed_at - interval '60 seconds' then return 'pending'; end if;
  update public.ai_wallet_auto_topup_registrations set late_token_id = p_token,
    late_revocation_requested_at = observed_at where consent_id = p_id;
  return 'claimed';
end $$;

revoke all on function public.reconcile_late_wallet_mandate(uuid,text,text,text,text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.reconcile_late_wallet_mandate(uuid,text,text,text,text,text,text,text) to service_role;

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

  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.id <> p_id and old.disabled_at is not null
      and r.checkout_kind = 'standard_checkout' and r.checkout_opened_at is not null
      and old.provider_revoked_at is null and r.late_token_closed_at is null and r.mandate_expires_at > clock_timestamp()
  ) then return 'earlier_standard_checkout_unresolved'; end if;

  -- An earlier disabled or uncertain registration can still be payable at
  -- the provider until its checkout deadline.
  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.currency = s.currency and old.id is distinct from p_id
      and old.disabled_at is not null and old.verified_at is null
      and r.provider_cancelled_at is null and r.late_token_closed_at is null
      and r.checkout_expires_at > clock_timestamp()
  ) then return 'earlier_registration_unresolved'; end if;

  perform public.record_wallet_auto_topup_consent(p_id,p_brand,p_owner,'INR',p_threshold,p_net,p_tax_policy,p_tax_bps,
    p_total,p_cycle_cap,p_consent);
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and brand_id = p_brand;
  if c.disabled_at is not null or c.verified_at is not null then return 'closed'; end if;
  insert into public.ai_wallet_auto_topup_registrations(consent_id,created_at,checkout_expires_at,mandate_expires_at)
    values(p_id,action_at,action_at+interval '1 hour',action_at+interval '90 days') on conflict(consent_id) do nothing;
  return case when found then 'claimed' else 'already_claimed' end;
end $$;

create or replace function public.claim_wallet_standard_checkout(
  p_id uuid, p_brand text, p_owner text, p_threshold bigint, p_net bigint, p_tax_policy text,
  p_tax_bps integer, p_total bigint, p_cycle_cap bigint, p_consent text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  outcome text;
begin
  outcome := public.claim_wallet_auto_topup_registration(p_id,p_brand,p_owner,p_threshold,p_net,p_tax_policy,
    p_tax_bps,p_total,p_cycle_cap,p_consent);
  if outcome = 'claimed' then
    update public.ai_wallet_auto_topup_registrations set checkout_kind = 'standard_checkout' where consent_id = p_id;
  end if;
  return outcome;
end $$;
