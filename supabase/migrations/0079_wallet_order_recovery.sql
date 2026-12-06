-- Attach an independently verified provider order to a timed-out local intent.
-- The provider lookup and receipt/amount validation happen in the admin service.
create table public.ai_wallet_order_recovery_audit (
 id uuid primary key default gen_random_uuid(),
 recharge_id uuid not null references public.ai_wallet_recharges(id),
 brand_id text not null references public.brands(id),
 provider_order_id text not null,
 operator_user_id text not null check(length(operator_user_id) between 2 and 128),
 provider_status text not null check(provider_status in ('created','attempted','paid')),
 created_at timestamptz not null default now()
);
create index ai_wallet_order_recovery_audit_recharge_idx
 on public.ai_wallet_order_recovery_audit(recharge_id,created_at desc);
alter table public.ai_wallet_order_recovery_audit enable row level security;
revoke all on public.ai_wallet_order_recovery_audit from public,anon,authenticated;
grant select on public.ai_wallet_order_recovery_audit to service_role;

create function public.attach_verified_wallet_order(p_recharge uuid,p_order text,
 p_amount bigint,p_currency text,p_operator text,p_provider_status text)
returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_recharges%rowtype;
begin
 if nullif(trim(p_operator),'') is null or length(p_operator)>128 or
    p_order is null or p_order !~ '^order_[A-Za-z0-9]+$' or
    p_provider_status is null or p_provider_status not in ('created','attempted','paid') then
   raise exception 'Invalid recovery evidence';
 end if;
 select * into r from public.ai_wallet_recharges where id=p_recharge for update;
 if not found then raise exception 'Recharge not found'; end if;
 if r.review_required then raise exception 'Recharge requires review'; end if;
 if r.status='order_created' and r.provider_order_id=p_order then return 'already_attached'; end if;
 if r.status<>'intent' or r.provider_order_id is not null or
    r.total_paise<>p_amount or r.currency<>p_currency then
   raise exception 'Recharge recovery conflict';
 end if;
 update public.ai_wallet_recharges set provider_order_id=p_order,
  status='order_created',updated_at=now() where id=p_recharge;
 insert into public.ai_wallet_order_recovery_audit(recharge_id,brand_id,provider_order_id,
  operator_user_id,provider_status)
 values(p_recharge,r.brand_id,p_order,p_operator,p_provider_status);
 return 'attached';
end $$;
revoke all on function public.attach_verified_wallet_order(uuid,text,bigint,text,text,text)
 from public,anon,authenticated;
grant execute on function public.attach_verified_wallet_order(uuid,text,bigint,text,text,text)
 to service_role;
