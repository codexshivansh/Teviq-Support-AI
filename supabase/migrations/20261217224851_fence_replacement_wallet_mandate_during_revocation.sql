-- A canceled local consent can still have a usable provider mandate.
-- The lock held by both enrollment entry points also guards revocation.
create function public.wallet_auto_topup_pending_mandate_revocation(p_brand text, p_owner text, p_excluding uuid)
returns uuid language sql security invoker set search_path = '' as $$
  select consent.id
  from public.billing_subscriptions subscription
  join public.ai_wallet_auto_topup_consents consent
    on consent.subscription_id = subscription.id and consent.brand_id = subscription.brand_id
    and consent.currency = subscription.currency
  where subscription.brand_id = p_brand and subscription.owner_user_id = p_owner
    and consent.id is distinct from p_excluding and consent.disabled_at is not null
    and consent.verified_at is not null and consent.provider_revoked_at is null
    and consent.provider_expires_at > clock_timestamp()
  order by (consent.owner_user_id = p_owner) desc, consent.disabled_at desc, consent.id
  limit 1;
$$;

revoke all on function public.wallet_auto_topup_pending_mandate_revocation(text,text,uuid)
  from public, anon, authenticated;
grant execute on function public.wallet_auto_topup_pending_mandate_revocation(text,text,uuid)
  to service_role;

create or replace function public.wallet_auto_topup_setup_block(p_brand text, p_owner text, p_excluding uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  checked_at timestamptz := clock_timestamp();
begin
  select * into s from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner;
  if not found then return 'not_found'; end if;
  if s.currency is distinct from 'INR' or s.review_required or s.renewal_charge_review_required
    or s.subscription_refund_review_required or s.paid_until is null or s.paid_until <= checked_at
    or not exists (
      select 1 from public.ai_usage_cycles u join public.billing_subscription_payments p
        on p.payment_id = u.source_payment_id and p.subscription_id = s.id
        and p.period_start = u.period_start and p.period_end = u.period_end
      where u.subscription_id = s.id and u.brand_id = p_brand and u.cycle_kind = 'paid'
        and u.period_start <= date_trunc('second', checked_at) and u.period_end = s.paid_until
    ) then return 'paid_cycle_required'; end if;

  if public.wallet_auto_topup_pending_mandate_revocation(p_brand,p_owner,p_excluding) is not null then
    return 'earlier_mandate_revocation_unconfirmed';
  end if;

  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.id is distinct from p_excluding and old.disabled_at is not null
      and old.verified_at is null and r.checkout_kind = 'standard_checkout' and r.checkout_opened_at is not null
      and old.provider_revoked_at is null and r.late_token_closed_at is null and r.mandate_expires_at > checked_at
  ) then return 'earlier_standard_checkout_unresolved'; end if;

  -- Hosted links can escape before a create response arrives. A direct order
  -- stays private until the open RPC records that checkout was exposed.
  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents old on old.id = r.consent_id
    where old.subscription_id = s.id and old.currency = s.currency and old.id is distinct from p_excluding
      and old.disabled_at is not null and old.verified_at is null
      and r.provider_cancelled_at is null and r.late_token_closed_at is null
      and (r.checkout_kind <> 'standard_checkout' or r.checkout_opened_at is not null or r.late_payment_id is not null)
      and r.checkout_expires_at > checked_at
  ) then return 'earlier_registration_unresolved'; end if;
  return null;
end $$;
