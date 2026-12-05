-- Reserve a short authorization window before the first scheduled charge.
-- Legacy 72-hour test rows remain valid, but cannot newly open a shortened trial.
alter table public.billing_subscriptions drop constraint billing_subscriptions_check;
alter table public.billing_subscriptions add constraint billing_subscriptions_trial_window_check
  check (trial_ends_at >= trial_started_at + interval '72 hours'
    and trial_ends_at <= trial_started_at + interval '78 hours');
alter table public.billing_subscriptions add column retry_required boolean not null default false;

create or replace function public.start_subscription_trial(p_id uuid) returns void
language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype;
begin
 select * into strict s from public.billing_subscriptions where id=p_id for update;
 perform 1 from public.brands where id=s.brand_id for update;
 if s.provider_status <> 'authenticated'
    or s.provider_subscription_id is null
    or s.cancel_requested_at is not null
    or s.cancelled_at is not null
    or s.review_required
    or s.retry_required
    or s.trial_ends_at <= now()
    or (s.access_started_at is null and s.trial_ends_at < now()+interval '72 hours') then
   raise exception 'Full trial authorization is not active';
 end if;
 if exists(select 1 from public.ai_trial_limits where brand_id=s.brand_id and access_mode='internal') then
   raise exception 'Existing internal access';
 end if;
 if s.paid_until is not null then return; end if;
 if exists(select 1 from public.ai_trial_limits where brand_id=s.brand_id and access_mode='paid' and ends_at>now()) then
   raise exception 'Existing paid access';
 end if;
 insert into public.ai_trial_limits(brand_id,enabled,access_mode,no_cap,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
 values(s.brand_id,true,'trial',false,coalesce(s.access_started_at,now()),s.trial_ends_at,s.max_calls_per_day,s.max_tokens_per_day)
 on conflict(brand_id) do update set enabled=true,access_mode='trial',no_cap=false,
   starts_at=excluded.starts_at,ends_at=excluded.ends_at,
   max_calls_per_day=excluded.max_calls_per_day,max_tokens_per_day=excluded.max_tokens_per_day;
 update public.billing_subscriptions set access_started_at=coalesce(access_started_at,now()) where id=p_id;
end $$;
revoke all on function public.start_subscription_trial(uuid) from public,anon,authenticated;
grant execute on function public.start_subscription_trial(uuid) to service_role;
