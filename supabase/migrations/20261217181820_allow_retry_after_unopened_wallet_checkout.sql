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

  -- Hosted links may have escaped before a timed-out create response. For a
  -- direct order the customer receives checkout credentials only after the
  -- locked open RPC records checkout_opened_at. A disabled unopened order
  -- cannot pass that RPC and does not block a replacement.
  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.currency = s.currency and old.id is distinct from p_id
      and old.disabled_at is not null and old.verified_at is null
      and r.provider_cancelled_at is null and r.late_token_closed_at is null
      and (r.checkout_kind <> 'standard_checkout' or r.checkout_opened_at is not null or r.late_payment_id is not null)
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
