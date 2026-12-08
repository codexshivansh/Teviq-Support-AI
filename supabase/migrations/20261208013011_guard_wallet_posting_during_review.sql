create or replace function public.post_verified_wallet_recharge(
 p_recharge uuid,p_brand text,p_order text,p_payment text,p_amount bigint,p_currency text
) returns text language plpgsql security definer set search_path = '' as $$
declare r public.ai_wallet_recharges%rowtype; result text;
begin
 select * into r from public.ai_wallet_recharges where id=p_recharge for update;
 if not found or r.brand_id is distinct from p_brand then raise exception 'Recharge not found'; end if;
 if r.status='paid' then
  if r.provider_order_id=p_order and r.provider_payment_id=p_payment and
     r.total_paise=p_amount and r.currency=p_currency then return 'already_posted'; end if;
  raise exception 'Conflicting captured payment';
 end if;
 if r.review_required then raise exception 'Recharge requires review'; end if;
 if r.status<>'order_created' or r.provider_order_id is distinct from p_order or
    p_order is null or p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]+$' or
    p_amount is distinct from r.total_paise or p_currency is distinct from r.currency
 then raise exception 'Payment evidence mismatch'; end if;
 result:=public.post_wallet_credit(gen_random_uuid(),r.brand_id,'recharge:'||r.id,r.net_paise*10000);
 if result is null or result not in ('posted','already_posted') then raise exception 'Credit posting failed'; end if;
 update public.ai_wallet_recharges set status='paid',provider_payment_id=p_payment,
  paid_at=now(),updated_at=now() where id=r.id;
 return 'posted';
end $$;
revoke all on function public.post_verified_wallet_recharge(uuid,text,text,text,bigint,text)
 from public,anon,authenticated;
grant execute on function public.post_verified_wallet_recharge(uuid,text,text,text,bigint,text)
 to service_role;
