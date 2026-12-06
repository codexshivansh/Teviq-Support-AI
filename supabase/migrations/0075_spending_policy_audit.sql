create table public.ai_spending_policy_audit (
 id uuid primary key default gen_random_uuid(),
 brand_id text not null references public.brands(id),
 actor_user_id text not null,
 old_daily_cap_subpaise bigint,
 new_daily_cap_subpaise bigint,
 old_cycle_cap_subpaise bigint,
 new_cycle_cap_subpaise bigint,
 old_business_timezone text,
 new_business_timezone text not null,
 created_at timestamptz not null default now()
);
create index ai_spending_policy_audit_brand_time_idx
 on public.ai_spending_policy_audit(brand_id,created_at desc);
alter table public.ai_spending_policy_audit enable row level security;
revoke all on public.ai_spending_policy_audit from public,anon,authenticated;
grant select on public.ai_spending_policy_audit to service_role;

-- The actor comes from the authenticated route, never from customer input.
create function public.update_ai_spending_caps(p_brand text,p_actor text,p_daily bigint,
 p_cycle bigint,p_timezone text) returns void language plpgsql security definer
 set search_path=public as $$
declare old_policy public.ai_spending_policies%rowtype;
begin
 if nullif(trim(p_actor),'') is null or
   (p_daily is not null and p_daily<0) or (p_cycle is not null and p_cycle<0)
   or not exists(select 1 from pg_timezone_names where name=p_timezone) then
   raise exception 'Invalid spending policy';
 end if;
 insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
 perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
 select * into old_policy from public.ai_spending_policies where brand_id=p_brand;
 insert into public.ai_spending_policies(brand_id,daily_cap_subpaise,cycle_cap_subpaise,business_timezone)
 values(p_brand,p_daily,p_cycle,p_timezone)
 on conflict(brand_id) do update set daily_cap_subpaise=excluded.daily_cap_subpaise,
   cycle_cap_subpaise=excluded.cycle_cap_subpaise,business_timezone=excluded.business_timezone,
   updated_at=now();
 insert into public.ai_spending_policy_audit(brand_id,actor_user_id,
   old_daily_cap_subpaise,new_daily_cap_subpaise,old_cycle_cap_subpaise,new_cycle_cap_subpaise,
   old_business_timezone,new_business_timezone)
 values(p_brand,p_actor,old_policy.daily_cap_subpaise,p_daily,
   old_policy.cycle_cap_subpaise,p_cycle,old_policy.business_timezone,p_timezone);
end $$;
revoke all on function public.update_ai_spending_caps(text,text,bigint,bigint,text)
 from public,anon,authenticated;
grant execute on function public.update_ai_spending_caps(text,text,bigint,bigint,text)
 to service_role;
revoke all on function public.set_ai_spending_caps(text,bigint,bigint,text) from service_role;
