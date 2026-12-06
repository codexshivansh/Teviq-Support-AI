-- Grace is only for a previously paid tenant whose renewal failure was
-- checked with the provider after the due time. It cannot create a new
-- allowance and is unavailable to the legacy unfunded AI path.
alter table public.ai_wallet_reservations
 add column grace_reservation boolean not null default false;

create function public.billing_grace_eligible(p_brand text,p_channel text)
returns boolean language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype;
begin
 select * into s from public.billing_subscriptions where brand_id=p_brand;
 if not found or s.paid_until is null or s.access_started_at is null
    or s.cancel_requested_at is not null or s.cancelled_at is not null
    or s.review_required or s.provider_status not in ('pending','halted')
    or s.last_checked_at is null or s.last_checked_at<s.paid_until
    or now()<s.paid_until or now()>=s.paid_until+interval '48 hours'
    or not (s.features ? p_channel) then return false; end if;
 return exists(select 1 from public.ai_usage_cycles c
   where c.brand_id=p_brand and c.subscription_id=s.id and c.cycle_kind='paid'
     and c.period_end=s.paid_until and c.source_payment_id is not null);
end $$;
revoke all on function public.billing_grace_eligible(text,text) from public,anon,authenticated;
grant execute on function public.billing_grace_eligible(text,text) to service_role;

-- Preserve the temporary daily cap, but bypass the expired paid access row
-- only after the grace predicate above succeeds. Same advisory lock as legacy.
create function public.reserve_ai_usage_for_grace(p_id uuid,p_brand text,p_channel text,
 p_model text,p_reserved_tokens integer,p_global_max_tokens integer)
returns text language plpgsql security definer set search_path=public as $$
declare v_limit public.ai_trial_limits%rowtype;
 v_day date:=(now() at time zone 'Asia/Kolkata')::date;
 v_calls integer; v_tokens bigint;
begin
 if p_id is null or p_reserved_tokens is null or p_global_max_tokens is null
   or p_reserved_tokens<=0 or p_global_max_tokens<=0
   or p_channel not in ('widget','whatsapp','instagram') then
   raise exception 'Invalid usage reservation';
 end if;
 perform pg_advisory_xact_lock(71224701);
 if not public.billing_grace_eligible(p_brand,p_channel) then return 'grace_ineligible'; end if;
 select * into v_limit from public.ai_trial_limits where brand_id=p_brand;
 if not found or not v_limit.enabled or v_limit.access_mode<>'paid' then return 'access_disabled'; end if;
 select count(*),coalesce(sum(coalesce(total_tokens,reserved_tokens)),0)
   into v_calls,v_tokens from public.ai_usage_events
   where brand_id=p_brand and usage_day=v_day;
 if v_calls>=v_limit.max_calls_per_day or v_tokens+p_reserved_tokens>v_limit.max_tokens_per_day then
   return 'brand_limit';
 end if;
 select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) into v_tokens
   from public.ai_usage_events where usage_day=v_day
   and not (brand_id='teviq' and exists(select 1 from public.ai_trial_limits
     where brand_id='teviq' and access_mode='internal'));
 if v_tokens+p_reserved_tokens>p_global_max_tokens then return 'global_limit'; end if;
 insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
   values(p_id,p_brand,v_day,p_channel,p_model,p_reserved_tokens);
 return 'allowed';
end $$;
revoke all on function public.reserve_ai_usage_for_grace(uuid,text,text,text,integer,integer)
 from public,anon,authenticated,service_role;

create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
 p_max_tokens integer,p_rate bigint) returns text language plpgsql security definer set search_path=public as $$
declare c public.ai_usage_cycles%rowtype; a public.ai_credit_accounts%rowtype;
 included bigint; shortfall bigint; cost bigint; grace boolean;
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
grant execute on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint)
 to service_role;

create or replace function public.settle_wallet_usage(p_id uuid,p_actual integer)
returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_reservations%rowtype;
 c public.ai_usage_cycles%rowtype;
 used_included bigint; used_credit bigint; refund bigint; available_included bigint;
begin
 select * into r from public.ai_wallet_reservations where id=p_id for update;
 if not found then raise exception 'Unknown reservation'; end if;
 if r.status='settled' then
   if r.actual_tokens=p_actual then return 'already_settled'; end if;
   raise exception 'Conflicting settlement';
 end if;
 if p_actual is null then
   update public.ai_wallet_reservations set status='unknown' where id=p_id;
   return 'unknown';
 end if;
 if p_actual<0 or p_actual>r.max_tokens then raise exception 'Usage exceeds reservation'; end if;
 perform 1 from public.ai_credit_accounts where brand_id=r.brand_id for update;
 select * into c from public.ai_usage_cycles where id=r.cycle_id for update;
 available_included:=c.included_allowance-c.included_used-c.included_reserved;
 used_included:=case when r.grace_reservation then 0 else
   least(p_actual,r.included_reserved+available_included) end;
 used_credit:=((p_actual-used_included)*r.rate_subpaise_per_million+999999)/1000000;
 refund:=r.credit_reserved_subpaise-used_credit;
 if refund<0 then raise exception 'Settlement exceeds funded reservation'; end if;
 update public.ai_usage_cycles set included_reserved=included_reserved-r.included_reserved,
   included_used=included_used+used_included where id=r.cycle_id;
 update public.ai_credit_accounts set reserved_subpaise=reserved_subpaise-r.credit_reserved_subpaise,
   available_subpaise=available_subpaise+refund where brand_id=r.brand_id;
 if used_credit>0 then
   insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
   values(gen_random_uuid(),r.brand_id,r.id,'usage',-used_credit,'usage:'||r.id);
 end if;
 update public.ai_wallet_reservations set status='settled',actual_tokens=p_actual,settled_at=now()
   where id=p_id;
 return 'settled';
end $$;
revoke all on function public.settle_wallet_usage(uuid,integer) from public,anon,authenticated;
grant execute on function public.settle_wallet_usage(uuid,integer) to service_role;

create or replace function public.reserve_funded_ai_usage(p_id uuid,p_brand text,p_channel text,
 p_model text,p_max_tokens integer,p_global_daily_max integer,p_rate bigint)
returns text language plpgsql security definer set search_path=public as $$
declare safety text; wallet text;
begin
 if public.billing_grace_eligible(p_brand,p_channel) then
   safety:=public.reserve_ai_usage_for_grace(p_id,p_brand,p_channel,p_model,
     p_max_tokens,p_global_daily_max);
 else
   safety:=public.reserve_ai_usage(p_id,p_brand,p_channel,p_model,
     p_max_tokens,p_global_daily_max);
 end if;
 if safety<>'allowed' then return safety; end if;
 wallet:=public.reserve_wallet_usage(p_id,p_brand,p_channel,p_model,p_max_tokens,p_rate);
 if wallet<>'allowed' then
   raise exception 'Funded AI reservation rejected: %',wallet using errcode='P0001';
 end if;
 return 'allowed';
end $$;
revoke all on function public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint)
 from public,anon,authenticated;
grant execute on function public.reserve_funded_ai_usage(uuid,text,text,text,integer,integer,bigint)
 to service_role;
