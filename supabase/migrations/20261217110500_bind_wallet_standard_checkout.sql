alter table public.ai_wallet_auto_topup_registrations
  add column checkout_kind text not null default 'registration_link'
    check (checkout_kind in ('registration_link', 'standard_checkout')),
  add column checkout_opened_at timestamptz,
  add column late_payment_id text unique check (late_payment_id ~ '^pay_[A-Za-z0-9]+$');

-- Replace the original unnamed all-or-none provider binding constraint.
do $$
declare contract name;
begin
  select conname into strict contract from pg_constraint
    where conrelid = 'public.ai_wallet_auto_topup_registrations'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) like '%provider_invoice_id IS NULL%'
      and pg_get_constraintdef(oid) like '%bound_at IS NULL%';
  execute format('alter table public.ai_wallet_auto_topup_registrations drop constraint %I', contract);
end $$;

alter table public.ai_wallet_auto_topup_registrations add constraint wallet_registration_provider_binding check (
  (provider_invoice_id is null and provider_order_id is null and provider_customer_id is null and bound_at is null)
  or (provider_order_id is not null and provider_customer_id is not null and bound_at is not null and bound_at >= created_at
    and ((checkout_kind = 'standard_checkout' and provider_invoice_id is null)
      or (checkout_kind = 'registration_link' and provider_invoice_id is not null)))
), add constraint wallet_standard_checkout_exposure check (
  (checkout_opened_at is null or (checkout_kind = 'standard_checkout' and bound_at is not null
    and checkout_opened_at >= bound_at and checkout_opened_at < checkout_expires_at))
  and (late_payment_id is null or checkout_opened_at is not null)
);

create function public.claim_wallet_standard_checkout(
  p_id uuid, p_brand text, p_owner text, p_threshold bigint, p_net bigint, p_tax_policy text,
  p_tax_bps integer, p_total bigint, p_cycle_cap bigint, p_consent text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  outcome text;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  -- A direct order has no documented cancellation API. Keep a disabled,
  -- exposed order fenced while its provider mandate window remains open.
  if exists (
    select 1 from public.ai_wallet_auto_topup_registrations r
    join public.ai_wallet_auto_topup_consents c on c.id = r.consent_id
    where c.subscription_id = subscription and c.id <> p_id and c.disabled_at is not null
      and r.checkout_kind = 'standard_checkout' and r.checkout_opened_at is not null
      and c.provider_revoked_at is null and r.mandate_expires_at > clock_timestamp()
  ) then return 'earlier_standard_checkout_unresolved'; end if;

  outcome := public.claim_wallet_auto_topup_registration(p_id,p_brand,p_owner,p_threshold,p_net,p_tax_policy,
    p_tax_bps,p_total,p_cycle_cap,p_consent);
  if outcome = 'claimed' then
    update public.ai_wallet_auto_topup_registrations set checkout_kind = 'standard_checkout' where consent_id = p_id;
  end if;
  return outcome;
end $$;

create function public.bind_wallet_standard_checkout(
  p_id uuid, p_brand text, p_owner text, p_order text, p_customer text, p_amount bigint, p_expiry timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  c public.ai_wallet_auto_topup_consents%rowtype;
  r public.ai_wallet_auto_topup_registrations%rowtype;
begin
  select id into strict subscription from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict c from public.ai_wallet_auto_topup_consents
    where id = p_id and subscription_id = subscription and brand_id = p_brand and owner_user_id = p_owner;
  select * into strict r from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if r.checkout_kind <> 'standard_checkout' or p_amount is distinct from c.total_paise
    or p_expiry is distinct from r.mandate_expires_at or coalesce(p_order,'') !~ '^order_[A-Za-z0-9]+$'
    or coalesce(p_customer,'') !~ '^cust_[A-Za-z0-9]+$' then
    raise exception 'wallet_standard_checkout_binding_invalid';
  end if;
  if r.bound_at is not null then
    if (r.provider_order_id,r.provider_customer_id) is distinct from (p_order,p_customer) then
      raise exception 'wallet_standard_checkout_binding_conflict';
    end if;
    return 'already_bound';
  end if;
  update public.ai_wallet_auto_topup_registrations set provider_order_id = p_order, provider_customer_id = p_customer,
    bound_at = clock_timestamp() where consent_id = p_id;
  return 'bound';
end $$;

create function public.open_wallet_standard_checkout(p_id uuid, p_brand text, p_owner text, p_order text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  c public.ai_wallet_auto_topup_consents%rowtype;
  r public.ai_wallet_auto_topup_registrations%rowtype;
  observed_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and subscription_id = s.id
    and brand_id = p_brand and owner_user_id = p_owner;
  select * into strict r from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if r.checkout_kind <> 'standard_checkout' or r.bound_at is null or p_order is distinct from r.provider_order_id then
    raise exception 'wallet_standard_checkout_binding_invalid';
  end if;
  observed_at := clock_timestamp();
  if c.disabled_at is not null or c.verified_at is not null or r.late_payment_id is not null
    or r.checkout_expires_at <= observed_at then return 'closed'; end if;
  if s.currency is distinct from 'INR' or s.paid_until is null or s.paid_until <= observed_at
    or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required then
    return 'closed';
  end if;
  update public.ai_wallet_auto_topup_registrations set checkout_opened_at = observed_at
    where consent_id = p_id and checkout_opened_at is null;
  return 'open';
end $$;

create function public.verify_wallet_standard_checkout(
  p_id uuid, p_brand text, p_owner text, p_order text, p_customer text, p_token text,
  p_payment text, p_payment_at timestamptz, p_expiry timestamptz
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  c public.ai_wallet_auto_topup_consents%rowtype;
  r public.ai_wallet_auto_topup_registrations%rowtype;
begin
  select * into strict s from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and subscription_id = s.id
    and brand_id = p_brand and owner_user_id = p_owner;
  select * into strict r from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if r.checkout_kind <> 'standard_checkout' or r.checkout_opened_at is null or p_order is distinct from r.provider_order_id
    or p_customer is distinct from r.provider_customer_id or coalesce(p_payment,'') !~ '^pay_[A-Za-z0-9]+$'
    or p_payment_at is null or not isfinite(p_payment_at) or p_payment_at < date_trunc('second',r.checkout_opened_at)
    or p_payment_at > clock_timestamp() then raise exception 'wallet_standard_checkout_payment_invalid'; end if;
  if c.verified_at is null and (
    c.disabled_at is not null or r.checkout_expires_at <= clock_timestamp() or r.late_payment_id is not null
    or s.currency is distinct from 'INR' or s.paid_until is null or s.paid_until <= clock_timestamp()
    or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
  ) then
    if r.late_payment_id is not null and r.late_payment_id <> p_payment then
      raise exception 'wallet_standard_checkout_payment_conflict';
    end if;
    update public.ai_wallet_auto_topup_registrations set late_payment_id = p_payment where consent_id = p_id;
    return 'review_required';
  end if;
  if p_expiry is distinct from r.mandate_expires_at then raise exception 'wallet_standard_checkout_mandate_invalid'; end if;
  return public.bind_verified_wallet_auto_topup_authorization(p_id,p_brand,p_owner,'INR',p_customer,p_token,
    p_payment,c.total_paise,p_payment_at,p_expiry);
end $$;

revoke all on function public.claim_wallet_standard_checkout(uuid,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_wallet_standard_checkout(uuid,text,text,text,text,bigint,timestamptz),
  public.open_wallet_standard_checkout(uuid,text,text,text),
  public.verify_wallet_standard_checkout(uuid,text,text,text,text,text,text,timestamptz,timestamptz)
  from public, anon, authenticated;
grant execute on function public.claim_wallet_standard_checkout(uuid,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_wallet_standard_checkout(uuid,text,text,text,text,bigint,timestamptz),
  public.open_wallet_standard_checkout(uuid,text,text,text),
  public.verify_wallet_standard_checkout(uuid,text,text,text,text,text,text,timestamptz,timestamptz) to service_role;
