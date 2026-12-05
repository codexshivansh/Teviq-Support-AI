alter table public.billing_subscriptions add column provider_start_at timestamptz;
update public.billing_subscriptions set provider_start_at = trial_ends_at;
create function public.sync_initial_provider_start()
returns trigger language plpgsql set search_path=public as $$
begin
  if tg_op='INSERT' then
    new.provider_start_at := coalesce(new.provider_start_at,new.trial_ends_at);
  elsif new.trial_ends_at is distinct from old.trial_ends_at
    and old.provider_start_at=old.trial_ends_at then
    new.provider_start_at := new.trial_ends_at;
  end if;
  return new;
end $$;
create trigger sync_initial_provider_start_before_insert_or_update
before insert or update of trial_ends_at on public.billing_subscriptions
for each row execute function public.sync_initial_provider_start();
revoke all on function public.sync_initial_provider_start() from public,anon,authenticated;
alter table public.billing_subscriptions alter column provider_start_at set not null;

create table public.billing_mandate_replacements (
  id uuid primary key,
  subscription_id uuid not null references public.billing_subscriptions(id),
  old_provider_subscription_id text not null,
  provider_subscription_id text unique,
  provider_plan_id text not null,
  plan_version text not null,
  scheduled_start_at timestamptz not null,
  provider_status text not null default 'creating',
  consent_version text not null,
  consent_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  closed_at timestamptz,
  check (activated_at is null or provider_subscription_id is not null),
  check (closed_at is null or activated_at is null)
);
create unique index billing_one_open_replacement_per_subscription
  on public.billing_mandate_replacements(subscription_id)
  where activated_at is null and closed_at is null;
create index billing_replacements_by_subscription
  on public.billing_mandate_replacements(subscription_id,created_at desc);
alter table public.billing_mandate_replacements enable row level security;
revoke all on public.billing_mandate_replacements from public, anon, authenticated;
grant select, insert, update on public.billing_mandate_replacements to service_role;

create function public.create_renewal_mandate_intent(p_id uuid,p_replacement uuid,p_consent text)
returns void language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype;
begin
  select * into strict s from public.billing_subscriptions where id=p_id for update;
  if s.review_required or s.cancel_requested_at is not null or s.cancelled_at is not null
    or s.provider_status <> 'completed' or s.paid_until is null
    or s.paid_until <= now() + interval '72 hours' or s.access_started_at is null
    or exists(select 1 from public.billing_mandate_replacements where subscription_id=p_id and activated_at is null and closed_at is null)
  then raise exception 'Renewal mandate requires review'; end if;
  insert into public.billing_mandate_replacements
    (id,subscription_id,old_provider_subscription_id,provider_plan_id,plan_version,scheduled_start_at,consent_version)
  values(p_replacement,p_id,s.provider_subscription_id,s.provider_plan_id,s.plan_version,s.paid_until,p_consent);
end $$;

create function public.activate_renewal_mandate(p_replacement uuid)
returns void language plpgsql security definer set search_path=public as $$
declare r public.billing_mandate_replacements%rowtype;
declare s public.billing_subscriptions%rowtype;
declare v_subscription_id uuid;
begin
  select subscription_id into strict v_subscription_id from public.billing_mandate_replacements where id=p_replacement;
  select * into strict s from public.billing_subscriptions where id=v_subscription_id for update;
  select * into strict r from public.billing_mandate_replacements where id=p_replacement for update;
  if r.activated_at is not null then return; end if;
  if r.closed_at is not null or r.provider_subscription_id is null or r.provider_status <> 'authenticated'
    or s.provider_subscription_id <> r.old_provider_subscription_id
    or s.provider_status <> 'completed' or s.provider_plan_id <> r.provider_plan_id
    or s.plan_version <> r.plan_version or s.paid_until <> r.scheduled_start_at
    or s.paid_until <= now() or s.review_required or s.cancel_requested_at is not null
    or s.cancelled_at is not null
  then raise exception 'Renewal mandate cannot activate'; end if;
  update public.billing_subscriptions
    set provider_subscription_id=r.provider_subscription_id,
        provider_start_at=r.scheduled_start_at,
        provider_status='authenticated'
  where id=s.id;
  update public.billing_mandate_replacements set activated_at=now() where id=r.id;
end $$;
revoke all on function public.create_renewal_mandate_intent(uuid,uuid,text), public.activate_renewal_mandate(uuid)
  from public,anon,authenticated;
grant execute on function public.create_renewal_mandate_intent(uuid,uuid,text), public.activate_renewal_mandate(uuid)
  to service_role;
