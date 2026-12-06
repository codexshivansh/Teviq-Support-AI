-- Dormant foundation. No existing usage row is rewritten or reclassified.
create table public.ai_usage_cycles (
 id uuid primary key, brand_id text not null references public.brands(id),
 subscription_id uuid references public.billing_subscriptions(id),
 period_start timestamptz not null, period_end timestamptz not null,
 included_allowance bigint not null check(included_allowance>=0),
 included_used bigint not null default 0 check(included_used>=0),
 included_reserved bigint not null default 0 check(included_reserved>=0),
 unique(brand_id,period_start), check(period_end>period_start),
 check(included_used+included_reserved<=included_allowance)
);
create table public.ai_credit_accounts (
 brand_id text primary key references public.brands(id),
 available_subpaise bigint not null default 0 check(available_subpaise>=0),
 reserved_subpaise bigint not null default 0 check(reserved_subpaise>=0)
);
create table public.ai_credit_ledger (
 id uuid primary key, brand_id text not null references public.brands(id),
 reservation_id uuid, entry_type text not null check(entry_type in ('deposit','usage','refund','correction')),
 amount_subpaise bigint not null check(amount_subpaise<>0),
 reference text not null, created_at timestamptz not null default now(),
 unique(brand_id,reference)
);
create table public.ai_wallet_reservations (
 id uuid primary key, brand_id text not null references public.brands(id),
 cycle_id uuid not null references public.ai_usage_cycles(id),
 channel text not null check(channel in ('widget','whatsapp','instagram')),
 model text not null, max_tokens integer not null check(max_tokens>0),
 included_reserved bigint not null check(included_reserved>=0),
 credit_reserved_subpaise bigint not null check(credit_reserved_subpaise>=0),
 rate_subpaise_per_million bigint not null check(rate_subpaise_per_million>0),
 status text not null default 'reserved' check(status in ('reserved','settled','unknown')),
 actual_tokens integer check(actual_tokens>=0),
 created_at timestamptz not null default now(), settled_at timestamptz
);
create index ai_wallet_reservations_cycle_idx on public.ai_wallet_reservations(cycle_id,status);
create index ai_credit_ledger_brand_idx on public.ai_credit_ledger(brand_id,created_at);

alter table public.ai_usage_cycles enable row level security;
alter table public.ai_credit_accounts enable row level security;
alter table public.ai_credit_ledger enable row level security;
alter table public.ai_wallet_reservations enable row level security;
revoke all on public.ai_usage_cycles,public.ai_credit_accounts,public.ai_credit_ledger,public.ai_wallet_reservations from public,anon,authenticated;
grant select on public.ai_usage_cycles,public.ai_credit_accounts,public.ai_credit_ledger,public.ai_wallet_reservations to service_role;
grant insert,update on public.ai_usage_cycles to service_role;

-- Rates are passed only by the trusted backend and versioned on each reservation.
-- A locked account row serializes all channels for one tenant.
create function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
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
 cost:=(shortfall*p_rate+999999)/1000000;
 if cost>a.available_subpaise then return 'insufficient_credit'; end if;
 update public.ai_usage_cycles set included_reserved=included_reserved+included where id=c.id;
 update public.ai_credit_accounts set available_subpaise=available_subpaise-cost,reserved_subpaise=reserved_subpaise+cost where brand_id=p_brand;
 insert into public.ai_wallet_reservations(id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,credit_reserved_subpaise,rate_subpaise_per_million)
 values(p_id,p_brand,c.id,p_channel,p_model,p_max_tokens,included,cost,p_rate);
 return 'allowed';
end $$;

create function public.settle_wallet_usage(p_id uuid,p_actual integer) returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_reservations%rowtype; used_included bigint; used_credit bigint; refund bigint;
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
 used_included:=least(p_actual,r.included_reserved);
 used_credit:=((p_actual-used_included)*r.rate_subpaise_per_million+999999)/1000000;
 refund:=r.credit_reserved_subpaise-used_credit;
 update public.ai_usage_cycles set included_reserved=included_reserved-r.included_reserved,
 included_used=included_used+used_included where id=r.cycle_id;
 update public.ai_credit_accounts set reserved_subpaise=reserved_subpaise-r.credit_reserved_subpaise,
 available_subpaise=available_subpaise+refund where brand_id=r.brand_id;
 if used_credit>0 then
   insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
   values(gen_random_uuid(),r.brand_id,r.id,'usage',-used_credit,'usage:'||r.id);
 end if;
 update public.ai_wallet_reservations set status='settled',actual_tokens=p_actual,settled_at=now() where id=p_id;
 return 'settled';
end $$;
revoke all on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint),public.settle_wallet_usage(uuid,integer) from public,anon,authenticated;
grant execute on function public.reserve_wallet_usage(uuid,text,text,text,integer,bigint),public.settle_wallet_usage(uuid,integer) to service_role;

-- Credit posting is service-only. The caller must first verify gateway capture,
-- amount, currency and workspace ownership. The unique reference makes retries safe.
create function public.post_wallet_credit(p_id uuid,p_brand text,p_reference text,p_amount bigint)
returns text language plpgsql security definer set search_path=public as $$
declare existing public.ai_credit_ledger%rowtype;
begin
 if p_amount<=0 or coalesce(p_reference,'')='' then raise exception 'Invalid credit'; end if;
 insert into public.ai_credit_accounts(brand_id) values(p_brand) on conflict do nothing;
 perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
 select * into existing from public.ai_credit_ledger where brand_id=p_brand and reference=p_reference;
 if found then
   if existing.amount_subpaise=p_amount and existing.entry_type='deposit' then return 'already_posted'; end if;
   raise exception 'Conflicting credit reference';
 end if;
 insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
 values(p_id,p_brand,'deposit',p_amount,p_reference);
 update public.ai_credit_accounts set available_subpaise=available_subpaise+p_amount where brand_id=p_brand;
 return 'posted';
end $$;
revoke all on function public.post_wallet_credit(uuid,text,text,bigint) from public,anon,authenticated;
grant execute on function public.post_wallet_credit(uuid,text,text,bigint) to service_role;
