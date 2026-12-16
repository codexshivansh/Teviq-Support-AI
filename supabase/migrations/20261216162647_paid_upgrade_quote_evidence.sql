-- A confirmed payment must later bind to this immutable quote. This migration
-- creates quote evidence only. It cannot place an order or activate a plan.
create table public.billing_paid_upgrade_quotes (
  id uuid primary key,
  subscription_id uuid not null references public.billing_subscriptions(id),
  owner_user_id text not null,
  source_payment_id text not null references public.billing_subscription_payments(payment_id),
  provider_subscription_id text not null,
  current_plan_version text not null,
  target_plan_version text not null,
  current_amount_paise integer not null check (current_amount_paise > 0),
  target_amount_paise integer not null check (target_amount_paise > current_amount_paise),
  currency text not null check (currency = 'INR'),
  period_start timestamptz not null,
  period_end timestamptz not null,
  quoted_at timestamptz not null,
  expires_at timestamptz not null,
  subtotal_paise integer not null check (subtotal_paise >= 0),
  tax_policy_version text not null check (length(tax_policy_version) between 1 and 100),
  tax_basis_points integer not null check (tax_basis_points between 0 and 10000),
  tax_paise integer not null check (tax_paise >= 0),
  total_paise integer generated always as (subtotal_paise + tax_paise) stored,
  included_token_increment bigint not null check (included_token_increment >= 0),
  check (current_plan_version <> target_plan_version),
  check (period_start <= quoted_at and quoted_at < expires_at and expires_at <= period_end)
);
create index billing_paid_upgrade_quotes_subscription_idx
  on public.billing_paid_upgrade_quotes(subscription_id, quoted_at desc);
create index billing_paid_upgrade_quotes_source_payment_idx
  on public.billing_paid_upgrade_quotes(source_payment_id);
alter table public.billing_paid_upgrade_quotes enable row level security;
revoke all on public.billing_paid_upgrade_quotes from public, anon, authenticated, service_role;
grant select on public.billing_paid_upgrade_quotes to service_role;

-- The service supplies a verified catalog snapshot and explicit tax policy.
-- Both account and prior paid period are checked under the subscription lock.
create function public.record_paid_upgrade_quote(
  p_id uuid, p_brand text, p_owner text, p_target_plan text,
  p_target_amount integer, p_currency text, p_tax_policy_version text, p_tax_basis_points integer
) returns public.billing_paid_upgrade_quotes
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  paid public.billing_subscription_payments%rowtype;
  quote public.billing_paid_upgrade_quotes%rowtype;
  quoted_at timestamptz;
  remaining numeric;
  duration numeric;
  subtotal integer;
  token_difference bigint;
begin
  select * into strict s from public.billing_subscriptions
   where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into quote from public.billing_paid_upgrade_quotes where id = p_id;
  if found then
    if quote.subscription_id is distinct from s.id or quote.owner_user_id is distinct from p_owner
       or quote.target_plan_version is distinct from p_target_plan
       or quote.target_amount_paise is distinct from p_target_amount or quote.currency is distinct from p_currency
       or quote.tax_policy_version is distinct from p_tax_policy_version
       or quote.tax_basis_points is distinct from p_tax_basis_points then
      raise exception 'upgrade_quote_id_conflict';
    end if;
    return quote;
  end if;
  quoted_at := date_trunc('milliseconds', clock_timestamp());
  if s.paid_until is null or s.paid_until <= quoted_at or s.access_started_at is null
     or s.access_started_at > quoted_at or s.provider_status <> 'active'
     or s.provider_subscription_id is null or s.review_required
     or s.renewal_charge_review_required or s.subscription_refund_review_required
     or s.cancel_requested_at is not null or s.cancelled_at is not null
     or exists (select 1 from public.billing_mandate_replacements
       where subscription_id = s.id and activated_at is null and closed_at is null) then
    raise exception 'paid_upgrade_quote_ineligible';
  end if;
  token_difference := public.subscription_token_allowance(p_target_plan, false)
                    - public.subscription_token_allowance(s.plan_version, false);
  if token_difference is null or token_difference <= 0 or p_target_amount is null
     or p_target_amount <= s.amount_paise or p_currency is distinct from s.currency
     or p_tax_basis_points is null or p_tax_basis_points not between 0 and 10000
     or p_tax_policy_version is null or btrim(p_tax_policy_version) = ''
     or length(p_tax_policy_version) > 100 then
    raise exception 'invalid_upgrade_quote_terms';
  end if;

  select * into strict paid from public.billing_subscription_payments
    where subscription_id = s.id and provider_subscription_id = s.provider_subscription_id
      and period_end = s.paid_until and period_start <= quoted_at and amount_paise = s.amount_paise;
  -- Epoch interval values are exact numerics. Avoid floating point or
  -- prematurely rounding the fraction before rounding final minor units.
  remaining := extract(epoch from paid.period_end - quoted_at);
  duration := extract(epoch from paid.period_end - paid.period_start);
  subtotal := div(2 * (p_target_amount - s.amount_paise)::numeric * remaining + duration,
                  2 * duration)::integer;
  insert into public.billing_paid_upgrade_quotes (
    id, subscription_id, owner_user_id, source_payment_id, provider_subscription_id,
    current_plan_version, target_plan_version, current_amount_paise, target_amount_paise,
    currency, period_start, period_end, quoted_at, expires_at, subtotal_paise,
    tax_policy_version, tax_basis_points, tax_paise, included_token_increment
  ) values (
    p_id, s.id, p_owner, paid.payment_id, s.provider_subscription_id,
    s.plan_version, p_target_plan, s.amount_paise, p_target_amount,
    s.currency, paid.period_start, paid.period_end, quoted_at,
    least(quoted_at + interval '10 minutes', paid.period_end), subtotal,
    p_tax_policy_version, p_tax_basis_points,
    div(2 * subtotal::numeric * p_tax_basis_points + 10000, 20000)::integer,
    div(token_difference::numeric * remaining, duration)::bigint
  ) returning * into quote;
  return quote;
end
$$;
revoke all on function public.record_paid_upgrade_quote(uuid,text,text,text,integer,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.record_paid_upgrade_quote(uuid,text,text,text,integer,text,text,integer)
  to service_role;
