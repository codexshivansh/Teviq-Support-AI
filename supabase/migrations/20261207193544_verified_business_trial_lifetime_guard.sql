-- Opaque business IDs are provisioned only by an authoritative verification
-- workflow. Keep the consumption record independent of workspace deletion.
create table public.billing_verified_businesses (
  id uuid primary key default gen_random_uuid(),
  verified_at timestamptz not null default now(),
  trial_subscription_id uuid unique,
  trial_consumed_at timestamptz,
  check (trial_consumed_at is null or trial_subscription_id is not null)
);

create table public.billing_verified_business_workspaces (
  brand_id text primary key references public.brands(id),
  business_id uuid not null references public.billing_verified_businesses(id),
  bound_at timestamptz not null default now()
);
create index billing_verified_business_workspaces_business_idx
  on public.billing_verified_business_workspaces(business_id);

alter table public.billing_verified_businesses enable row level security;
alter table public.billing_verified_business_workspaces enable row level security;
revoke all on public.billing_verified_businesses, public.billing_verified_business_workspaces
  from public, anon, authenticated, service_role;

create schema if not exists teviq_billing_private;
revoke all on schema teviq_billing_private from public, anon, authenticated, service_role;

-- Legacy subscriptions remain unchanged until identity linkage is available.
-- Serialize linkage with the existing workspace row and reject retroactive
-- attachment. Historical subscriptions require an explicit verified backfill.
create function teviq_billing_private.bind_verified_business_workspace()
returns trigger language plpgsql set search_path = '' as $$
begin
  perform 1 from public.brands where id = new.brand_id for update;
  if exists (select 1 from public.billing_subscriptions where brand_id = new.brand_id) then
    raise exception 'verified_business_trial_history_requires_backfill';
  end if;
  return new;
end
$$;

create trigger bind_verified_business_workspace
  before insert on public.billing_verified_business_workspaces
  for each row execute function teviq_billing_private.bind_verified_business_workspace();

create function teviq_billing_private.enforce_verified_business_trial()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  business public.billing_verified_businesses%rowtype;
  linked_business_id uuid;
  starts_trial boolean;
begin
  if tg_op = 'INSERT' then
    starts_trial := new.access_started_at is not null;
    perform 1 from public.brands where id = new.brand_id for update;
  else
    starts_trial := old.access_started_at is null and new.access_started_at is not null;
    if not starts_trial and new.attempt_no = old.attempt_no then
      return new;
    end if;
  end if;

  select business_id into linked_business_id
    from public.billing_verified_business_workspaces where brand_id = new.brand_id;
  if not found then return new; end if;

  select * into strict business from public.billing_verified_businesses
    where id = linked_business_id for update;
  if business.trial_consumed_at is not null then
    raise exception 'verified_business_trial_already_used';
  end if;

  if business.trial_subscription_id is distinct from new.id
     and business.trial_subscription_id is not null
     and not exists (
       select 1 from public.billing_subscriptions as previous
        where previous.id = business.trial_subscription_id
          and previous.provider_status in ('cancelled', 'expired')
          and previous.cancelled_at is not null
          and previous.review_required is false
          and previous.access_started_at is null
          and previous.paid_until is null
     ) then
    raise exception 'verified_business_trial_checkout_pending';
  end if;

  update public.billing_verified_businesses
    set trial_subscription_id = new.id,
        trial_consumed_at = case when starts_trial then new.access_started_at else null end
    where id = business.id;
  return new;
end
$$;

create trigger enforce_verified_business_trial
  before insert or update of access_started_at, attempt_no on public.billing_subscriptions
  for each row execute function teviq_billing_private.enforce_verified_business_trial();

revoke all on function teviq_billing_private.bind_verified_business_workspace(),
  teviq_billing_private.enforce_verified_business_trial() from public, anon, authenticated, service_role;
