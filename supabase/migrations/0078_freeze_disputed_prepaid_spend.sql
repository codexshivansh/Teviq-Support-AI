-- An unresolved captured payment refund/identity dispute freezes new
-- prepaid-funded AI reservations. Included-only calls are still permitted.
create function public.guard_disputed_wallet_reservation()
returns trigger language plpgsql security definer set search_path=public as $$
begin
 if new.credit_reserved_subpaise>0 and exists(
   select 1 from public.ai_wallet_recharges
   where brand_id=new.brand_id and status='paid' and review_required
 ) then raise exception 'wallet_review_hold'; end if;
 return new;
end $$;
create trigger guard_disputed_wallet_reservation_before_insert
 before insert on public.ai_wallet_reservations
 for each row execute function public.guard_disputed_wallet_reservation();
revoke all on function public.guard_disputed_wallet_reservation() from public,anon,authenticated;
