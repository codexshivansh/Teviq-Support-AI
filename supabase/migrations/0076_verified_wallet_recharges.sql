-- Test-only checkout will persist an intent before contacting the provider.
-- Historical credits and usage remain untouched by this migration.
create table public.ai_wallet_recharges (
 id uuid primary key,
 brand_id text not null references public.brands(id),
 owner_user_id text not null,
 net_paise bigint not null check(net_paise>=10000),
 tax_paise bigint not null check(tax_paise>=0),
 total_paise bigint not null check(total_paise=net_paise+tax_paise),
 currency text not null default 'INR' check(currency='INR'),
 provider_order_id text unique,
 provider_payment_id text unique,
 status text not null default 'intent' check(status in ('intent','order_created','paid','review')),
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 paid_at timestamptz,
 check((status='paid')=(provider_payment_id is not null))
);
create unique index ai_wallet_recharges_one_open_order
 on public.ai_wallet_recharges(brand_id) where status in ('intent','order_created');
create index ai_wallet_recharges_brand_time
 on public.ai_wallet_recharges(brand_id,created_at desc);
alter table public.ai_wallet_recharges enable row level security;
revoke all on public.ai_wallet_recharges from public,anon,authenticated;
grant select,insert,update on public.ai_wallet_recharges to service_role;

create function public.post_verified_wallet_recharge(p_recharge uuid,p_brand text,
 p_order text,p_payment text,p_amount bigint,p_currency text)
returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_recharges%rowtype; result text;
begin
 select * into r from public.ai_wallet_recharges where id=p_recharge for update;
 if not found or r.brand_id<>p_brand then raise exception 'Recharge not found'; end if;
 if r.status='paid' then
   if r.provider_order_id=p_order and r.provider_payment_id=p_payment and
      r.total_paise=p_amount and r.currency=p_currency then return 'already_posted'; end if;
   raise exception 'Conflicting captured payment';
 end if;
 if r.status<>'order_created' or r.provider_order_id is distinct from p_order or
    p_payment is null or p_payment='' or p_amount<>r.total_paise or
    p_currency<>r.currency then raise exception 'Payment evidence mismatch'; end if;
 result:=public.post_wallet_credit(gen_random_uuid(),r.brand_id,
   'recharge:'||r.id,r.net_paise*10000);
 if result not in ('posted','already_posted') then raise exception 'Credit posting failed'; end if;
 update public.ai_wallet_recharges set status='paid',provider_payment_id=p_payment,
   paid_at=now(),updated_at=now() where id=r.id;
 return 'posted';
end $$;
revoke all on function public.post_verified_wallet_recharge(uuid,text,text,text,bigint,text)
 from public,anon,authenticated;
grant execute on function public.post_verified_wallet_recharge(uuid,text,text,text,bigint,text)
 to service_role;
