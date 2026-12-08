create index ai_wallet_reservations_brand_created_idx
  on public.ai_wallet_reservations(brand_id, created_at);

-- Use the same paid usage and outstanding holds for enforcement and display.
create function public.wallet_spending_capacity(p_brand text, p_cycle uuid)
returns table(daily_remaining numeric, cycle_remaining numeric, daily_reset_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  policy public.ai_spending_policies%rowtype;
  business_day date;
  day_start timestamptz;
  spent numeric;
begin
  select * into policy from public.ai_spending_policies where brand_id=p_brand;
  if found and policy.daily_cap_subpaise is not null then
    business_day := (now() at time zone policy.business_timezone)::date;
    day_start := business_day::timestamp at time zone policy.business_timezone;
    daily_reset_at := (business_day+1)::timestamp at time zone policy.business_timezone;
    select coalesce(sum(case when r.status='settled' then -coalesce(l.amount_subpaise,0)
      else r.credit_reserved_subpaise end),0) into spent
      from public.ai_wallet_reservations r
      left join public.ai_credit_ledger l on l.reservation_id=r.id and l.entry_type='usage'
      where r.brand_id=p_brand and r.created_at>=day_start and r.created_at<daily_reset_at;
    daily_remaining := greatest(0,policy.daily_cap_subpaise-spent);
  end if;
  if policy.cycle_cap_subpaise is not null and p_cycle is not null then
    select coalesce(sum(case when r.status='settled' then -coalesce(l.amount_subpaise,0)
      else r.credit_reserved_subpaise end),0) into spent
      from public.ai_wallet_reservations r
      left join public.ai_credit_ledger l on l.reservation_id=r.id and l.entry_type='usage'
      where r.brand_id=p_brand and r.cycle_id=p_cycle;
    cycle_remaining := greatest(0,policy.cycle_cap_subpaise-spent);
  end if;
  return next;
end
$$;
revoke all on function public.wallet_spending_capacity(text,uuid) from public,anon,authenticated;
grant execute on function public.wallet_spending_capacity(text,uuid) to service_role;

create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
 p_max_tokens integer,p_rate bigint) returns text language plpgsql security definer set search_path=public as $$
declare c public.ai_usage_cycles%rowtype; a public.ai_credit_accounts%rowtype;
 included bigint; shortfall bigint; cost bigint; grace boolean; capacity record;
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
 if cost>0 then
   select * into capacity from public.wallet_spending_capacity(p_brand,c.id);
   if cost>capacity.daily_remaining then return 'daily_spending_cap'; end if;
   if cost>capacity.cycle_remaining then return 'cycle_spending_cap'; end if;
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
