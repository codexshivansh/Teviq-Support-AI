create table public.ai_wallet_auto_topup_registrations (
  consent_id uuid primary key references public.ai_wallet_auto_topup_consents(id),
  created_at timestamptz not null,
  checkout_expires_at timestamptz not null check (checkout_expires_at > created_at),
  mandate_expires_at timestamptz not null check (mandate_expires_at > checkout_expires_at),
  provider_invoice_id text unique check (provider_invoice_id ~ '^inv_[A-Za-z0-9]+$'),
  provider_order_id text unique check (provider_order_id ~ '^order_[A-Za-z0-9]+$'),
  provider_customer_id text check (provider_customer_id ~ '^cust_[A-Za-z0-9]+$'),
  bound_at timestamptz,
  check (
    (provider_invoice_id is null and provider_order_id is null and provider_customer_id is null and bound_at is null)
    or (provider_invoice_id is not null and provider_order_id is not null and provider_customer_id is not null
      and bound_at is not null and bound_at >= created_at)
  )
);
alter table public.ai_wallet_auto_topup_registrations enable row level security;
revoke all on public.ai_wallet_auto_topup_registrations from public, anon, authenticated, service_role;
grant select on public.ai_wallet_auto_topup_registrations to service_role;

-- A committed claim authorizes one create request. A timeout never transfers
-- that authorization to a retry. Read-back or an expired checkout resolves it.
create function public.claim_wallet_auto_topup_registration(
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
      and old.disabled_at is not null and old.verified_at is null and r.checkout_expires_at > clock_timestamp()
  ) then return 'earlier_registration_unresolved'; end if;

  perform public.record_wallet_auto_topup_consent(p_id,p_brand,p_owner,'INR',p_threshold,p_net,p_tax_policy,p_tax_bps,
    p_total,p_cycle_cap,p_consent);
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and brand_id = p_brand;
  if c.disabled_at is not null or c.verified_at is not null then return 'closed'; end if;
  insert into public.ai_wallet_auto_topup_registrations(consent_id,created_at,checkout_expires_at,mandate_expires_at)
    values(p_id,action_at,action_at+interval '1 hour',action_at+interval '90 days') on conflict(consent_id) do nothing;
  return case when found then 'claimed' else 'already_claimed' end;
end $$;

create function public.bind_wallet_auto_topup_registration_link(
  p_id uuid, p_brand text, p_owner text, p_invoice text, p_order text, p_customer text,
  p_checkout_expires_at timestamptz, p_mandate_expires_at timestamptz, p_max_amount bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  subscription uuid;
  c public.ai_wallet_auto_topup_consents%rowtype;
  r public.ai_wallet_auto_topup_registrations%rowtype;
begin
  select id into strict subscription from public.billing_subscriptions where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict c from public.ai_wallet_auto_topup_consents where id = p_id and subscription_id = subscription
    and brand_id = p_brand and owner_user_id = p_owner;
  select * into strict r from public.ai_wallet_auto_topup_registrations where consent_id = p_id for update;
  if coalesce(p_invoice,'') !~ '^inv_[A-Za-z0-9]+$' or coalesce(p_order,'') !~ '^order_[A-Za-z0-9]+$'
    or coalesce(p_customer,'') !~ '^cust_[A-Za-z0-9]+$'
    or p_checkout_expires_at is distinct from r.checkout_expires_at
    or p_mandate_expires_at is distinct from r.mandate_expires_at or p_max_amount is distinct from c.total_paise then
    raise exception 'wallet_auto_topup_registration_evidence_mismatch';
  end if;
  if r.bound_at is not null then
    if (r.provider_invoice_id,r.provider_order_id,r.provider_customer_id) is distinct from (p_invoice,p_order,p_customer)
      then raise exception 'wallet_auto_topup_registration_conflict'; end if;
    return 'already_bound';
  end if;

  -- Persist a link returned after local cancellation for reconciliation. The
  -- owner route must never offer its URL or activate an already closed consent.
  update public.ai_wallet_auto_topup_registrations set provider_invoice_id = p_invoice, provider_order_id = p_order,
    provider_customer_id = p_customer, bound_at = clock_timestamp() where consent_id = p_id;
  return 'bound';
end $$;

revoke all on function public.claim_wallet_auto_topup_registration(uuid,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_wallet_auto_topup_registration_link(uuid,text,text,text,text,text,timestamptz,timestamptz,bigint)
  from public, anon, authenticated;
grant execute on function public.claim_wallet_auto_topup_registration(uuid,text,text,bigint,bigint,text,integer,bigint,bigint,text),
  public.bind_wallet_auto_topup_registration_link(uuid,text,text,text,text,text,timestamptz,timestamptz,bigint)
  to service_role;
