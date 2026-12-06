-- Optional limits apply only to prepaid-funded AI consumption. A locked
-- account row serializes policy changes and reservations for all channels.
create table public.ai_spending_policies (
 brand_id text primary key references public.brands(id),
 daily_cap_subpaise bigint check(daily_cap_subpaise>=0),
 cycle_cap_subpaise bigint check(cycle_cap_subpaise>=0),
 business_timezone text not null default 'Asia/Kolkata',
 updated_at timestamptz not null default now()
);
alter table public.ai_spending_policies enable row level security;
revoke all on public.ai_spending_policies from public,anon,authenticated;
grant select on public.ai_spending_policies to service_role;

create function public.set_ai_spending_caps(p_brand text,p_daily bigint,p_cycle bigint,p_timezone text)
returns void language plpgsql security definer set search_path=public as $$
begin
 if (p_daily is not null and p_daily<0) or (p_cycle is not null and p_cycle<0)
    or not exists(select 1 from pg_timezone_names where name=p_timezone) then
   raise exception 'Invalid spending policy';
 end if;
 insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
 perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
 insert into public.ai_spending_policies(brand_id,daily_cap_subpaise,cycle_cap_subpaise,business_timezone)
 values(p_brand,p_daily,p_cycle,p_timezone)
 on conflict(brand_id) do update set daily_cap_subpaise=excluded.daily_cap_subpaise,
   cycle_cap_subpaise=excluded.cycle_cap_subpaise,business_timezone=excluded.business_timezone,
   updated_at=now();
end $$;
revoke all on function public.set_ai_spending_caps(text,bigint,bigint,text) from public,anon,authenticated;
grant execute on function public.set_ai_spending_caps(text,bigint,bigint,text) to service_role;

create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
 p_max_tokens integer,p_rate bigint) returns text language plpgsql security definer set search_path=public as $$
declare c public.ai_usage_cycles%rowtype; a public.ai_credit_accounts%rowtype;
 policy public.ai_spending_policies%rowtype;
 included bigint; shortfall bigint; cost bigint; grace boolean;
 day_spent bigint; cycle_spent bigint;
begin
 if p_max_tokens<=0 or p_rate<=0 or p_channel not in ('widget','whatsapp','instagram') then
   raise exception 'Invalid reservation'; end if;
 grace:=public.billing_grace_eligible(p_brand,p_channel);
 if not grace and not public.billing_channel_allowed(p_brand,p_channel) then return 'channel_blocked'; end if;
 insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
 select * into a from public.ai_credit_accounts where brand_id=p_brand for update;
 if exists(select 1 from public.ai_wallet_reservations where id=p_id) then return 'duplicate'; end if;
 if grace then
   select * into c from public.ai_usage_cycles where brand_id=p_brand and cycle_kind='paid'
     and period_end=(select paid_until from public.billing_subscriptions where brand_id=p_brand)
     for update;
 else
   select * into c from public.ai_usage_cycles where brand_id=p_brand
     and period_start<=now() and period_end>now() for update;
 end if;
 if not found then return 'cycle_missing'; end if;
 included:=case when grace then 0 else
   least(p_max_tokens,c.included_allowance-c.included_used-c.included_reserved) end;
 shortfall:=p_max_tokens-included;
 if shortfall>0 and not grace and not exists(select 1 from public.ai_trial_limits
   where brand_id=p_brand and enabled and access_mode='paid'
     and starts_at<=now() and ends_at>now()) then return 'included_limit'; end if;
 cost:=(shortfall*p_rate+999999)/1000000;
 select * into policy from public.ai_spending_policies where brand_id=p_brand;
 if found and cost>0 then
   if policy.daily_cap_subpaise is not null then
     select coalesce(sum(case when r.status='settled' then
       -coalesce(l.amount_subpaise,0) else r.credit_reserved_subpaise end),0)
       into day_spent from public.ai_wallet_reservations r
       left join public.ai_credit_ledger l on l.reservation_id=r.id and l.entry_type='usage'
       where r.brand_id=p_brand and
       (r.created_at at time zone policy.business_timezone)::date=
       (now() at time zone policy.business_timezone)::date;
     if day_spent+cost>policy.daily_cap_subpaise then return 'daily_spending_cap'; end if;
   end if;
   if policy.cycle_cap_subpaise is not null then
     select coalesce(sum(case when r.status='settled' then
       -coalesce(l.amount_subpaise,0) else r.credit_reserved_subpaise end),0)
       into cycle_spent from public.ai_wallet_reservations r
       left join public.ai_credit_ledger l on l.reservation_id=r.id and l.entry_type='usage'
       where r.brand_id=p_brand and r.cycle_id=c.id;
     if cycle_spent+cost>policy.cycle_cap_subpaise then return 'cycle_spending_cap'; end if;
   end if;
 end if;
 if cost>a.available_subpaise then return 'insufficient_credit'; end if;
 update public.ai_usage_cycles set included_reserved=included_reserved+included where id=c.id;
 update public.ai_credit_accounts set available_subpaise=available_subpaise-cost,
   reserved_subpaise=reserved_subpaise+cost where brand_id=p_brand;
 insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,
   included_reserved,credit_reserved_subpaise,rate_subpaise_per_million,grace_reservation)
 values(p_id,p_brand,c.id,p_channel,p_model,p_max_tokens,included,cost,p_rate,grace);
 return 'allowed';
end $$;
revoke all on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint)
 from public,anon,authenticated;
grant execute on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint) to service_role;
