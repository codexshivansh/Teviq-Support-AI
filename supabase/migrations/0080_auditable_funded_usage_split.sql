-- Persist the actual funding split at settlement. Existing settled rows remain
-- NULL: their historical included/prepaid split cannot be inferred reliably.
alter table public.ai_wallet_reservations
 add column included_tokens_used bigint,
 add column prepaid_tokens_used bigint,
 add column credit_spent_subpaise bigint,
 add constraint settled_funding_split_complete check (
  status <> 'settled' or
  (included_tokens_used is not null and prepaid_tokens_used is not null and
   credit_spent_subpaise is not null) or
  (included_tokens_used is null and prepaid_tokens_used is null and
   credit_spent_subpaise is null)
 ),
 add constraint funded_usage_split_nonnegative check (
  (included_tokens_used is null or included_tokens_used >= 0) and
  (prepaid_tokens_used is null or prepaid_tokens_used >= 0) and
  (credit_spent_subpaise is null or credit_spent_subpaise >= 0)
 ),
 add constraint funded_usage_split_matches_actual check (
  included_tokens_used is null or
  included_tokens_used + prepaid_tokens_used = actual_tokens
 );

create or replace function public.settle_wallet_usage(p_id uuid,p_actual integer)
returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_reservations%rowtype;
 c public.ai_usage_cycles%rowtype;
 used_included bigint; used_prepaid bigint; used_credit bigint;
 refund bigint; available_included bigint;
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
 used_prepaid:=p_actual-used_included;
 used_credit:=(used_prepaid*r.rate_subpaise_per_million+999999)/1000000;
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
 update public.ai_wallet_reservations set status='settled',actual_tokens=p_actual,
   included_tokens_used=used_included,prepaid_tokens_used=used_prepaid,
   credit_spent_subpaise=used_credit,settled_at=now() where id=p_id;
 return 'settled';
end $$;
revoke all on function public.settle_wallet_usage(uuid,integer) from public,anon,authenticated;
grant execute on function public.settle_wallet_usage(uuid,integer) to service_role;
