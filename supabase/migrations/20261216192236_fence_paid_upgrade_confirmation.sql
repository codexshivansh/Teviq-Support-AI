-- Durable consent and an at-most-once claim for an external mandate create.
-- An outstanding claim must be reconciled before a second attempt is allowed.
alter table public.billing_paid_upgrade_quotes
  add constraint billing_paid_upgrade_quote_subscription_key unique (id, subscription_id);

create table public.billing_paid_upgrade_intents (
  quote_id uuid primary key,
  subscription_id uuid not null,
  target_provider_plan_id text not null check (target_provider_plan_id ~ '^plan_[A-Za-z0-9]+$'),
  consent_version text not null check (consent_version = 'paid-upgrade-v1'),
  confirmed_at timestamptz not null,
  provider_create_claimed_at timestamptz,
  closed_unstarted_at timestamptz,
  foreign key (quote_id, subscription_id) references public.billing_paid_upgrade_quotes(id, subscription_id),
  check (provider_create_claimed_at is null or provider_create_claimed_at >= confirmed_at),
  check (closed_unstarted_at is null or
    (provider_create_claimed_at is null and closed_unstarted_at >= confirmed_at))
);
create unique index billing_one_open_paid_upgrade_per_subscription
  on public.billing_paid_upgrade_intents(subscription_id) where closed_unstarted_at is null;
alter table public.billing_paid_upgrade_intents enable row level security;
revoke all on public.billing_paid_upgrade_intents from public, anon, authenticated, service_role;
grant select on public.billing_paid_upgrade_intents to service_role;

-- Both entry points use the parent subscription lock. The replacement trigger
-- protects legacy same-tier renewals, expired reactivations and downgrades too.
create function public.fence_mandate_replacement_from_paid_upgrade()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.billing_subscriptions where id = new.subscription_id for update;
  if exists (select 1 from public.billing_paid_upgrade_intents
    where subscription_id = new.subscription_id and closed_unstarted_at is null) then
    raise exception 'paid_upgrade_already_in_progress';
  end if;
  return new;
end $$;
revoke all on function public.fence_mandate_replacement_from_paid_upgrade() from public, anon, authenticated;
create trigger fence_mandate_replacement_from_paid_upgrade
before insert on public.billing_mandate_replacements
for each row when (new.activated_at is null and new.closed_at is null)
execute function public.fence_mandate_replacement_from_paid_upgrade();

create function public.assert_current_paid_upgrade_quote(
  s public.billing_subscriptions, q public.billing_paid_upgrade_quotes, action_at timestamptz
) returns void language plpgsql set search_path = '' as $$
begin
  if action_at < q.quoted_at or action_at >= q.expires_at
     or s.id is distinct from q.subscription_id or s.owner_user_id is distinct from q.owner_user_id
     or s.paid_until is distinct from q.period_end
     or s.provider_subscription_id is distinct from q.provider_subscription_id
     or s.provider_status is distinct from 'active'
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
revoke all on function public.assert_current_paid_upgrade_quote(
  public.billing_subscriptions, public.billing_paid_upgrade_quotes, timestamptz
) from public, anon, authenticated;

create function public.confirm_paid_upgrade_quote(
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
    where subscription_id = s.id and closed_unstarted_at is null) then
    raise exception 'paid_upgrade_already_in_progress';
  end if;
  insert into public.billing_paid_upgrade_intents (
    quote_id, subscription_id, target_provider_plan_id, consent_version, confirmed_at
  ) values (q.id, s.id, p_target_provider_plan, p_consent_version, action_at) returning * into intent;
  return intent;
end $$;

create function public.claim_paid_upgrade_mandate_creation(p_quote uuid, p_brand text, p_owner text)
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
  select * into strict intent from public.billing_paid_upgrade_intents
    where quote_id = q.id and subscription_id = s.id;
  if intent.closed_unstarted_at is not null then return 'closed'; end if;
  if intent.provider_create_claimed_at is not null then return 'already_claimed'; end if;
  action_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, action_at);
  update public.billing_paid_upgrade_intents
    set provider_create_claimed_at = action_at where quote_id = q.id;
  return 'claimed';
end $$;

create function public.close_unstarted_paid_upgrade(p_quote uuid, p_brand text, p_owner text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select i.* into strict intent from public.billing_paid_upgrade_intents i
    join public.billing_paid_upgrade_quotes q on q.id = i.quote_id
    where i.quote_id = p_quote and i.subscription_id = s.id and q.owner_user_id = p_owner;
  if intent.provider_create_claimed_at is not null then return 'reconciliation_required'; end if;
  if intent.closed_unstarted_at is not null then return 'closed'; end if;
  update public.billing_paid_upgrade_intents set closed_unstarted_at = clock_timestamp()
    where quote_id = intent.quote_id;
  return 'closed';
end $$;

revoke all on function
  public.confirm_paid_upgrade_quote(uuid,text,text,text,text,integer,text,text,integer),
  public.claim_paid_upgrade_mandate_creation(uuid,text,text),
  public.close_unstarted_paid_upgrade(uuid,text,text)
from public, anon, authenticated;
grant execute on function
  public.confirm_paid_upgrade_quote(uuid,text,text,text,text,integer,text,text,integer),
  public.claim_paid_upgrade_mandate_creation(uuid,text,text),
  public.close_unstarted_paid_upgrade(uuid,text,text)
to service_role;
