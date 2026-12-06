-- Wallet funding is available only to an active paid subscription.
create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
 p_max_tokens integer,p_rate bigint) returns text language plpgsql security definer set search_path=public as $$
declare c public.ai_usage_cycles%rowtype; a public.ai_credit_accounts%rowtype;
 included bigint; shortfall bigint; cost bigint;
begin
 if p_max_tokens<=0 or p_rate<=0 or p_channel not in ('widget','whatsapp','instagram') then raise exception 'Invalid reservation'; end if;
 if not public.billing_channel_allowed(p_brand,p_channel) then return 'channel_blocked'; end if;
 insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
 select * into a from public.ai_credit_accounts where brand_id=p_brand for update;
 if exists(select 1 from public.ai_wallet_reservations where id=p_id) then return 'duplicate'; end if;
 select * into c from public.ai_usage_cycles where brand_id=p_brand and period_start<=now() and period_end>now() for update;
 if not found then return 'cycle_missing'; end if;
 included:=least(p_max_tokens,c.included_allowance-c.included_used-c.included_reserved);
 shortfall:=p_max_tokens-included;
 if shortfall>0 and not exists(select 1 from public.ai_trial_limits
   where brand_id=p_brand and enabled and access_mode='paid'
   and starts_at<=now() and ends_at>now()) then return 'included_limit'; end if;
 cost:=(shortfall*p_rate+999999)/1000000;
 if cost>a.available_subpaise then return 'insufficient_credit'; end if;
 update public.ai_usage_cycles set included_reserved=included_reserved+included where id=c.id;
 update public.ai_credit_accounts set available_subpaise=available_subpaise-cost,reserved_subpaise=reserved_subpaise+cost where brand_id=p_brand;
 insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,credit_reserved_subpaise,rate_subpaise_per_million)
 values(p_id,p_brand,c.id,p_channel,p_model,p_max_tokens,included,cost,p_rate);
 return 'allowed';
end $$;

