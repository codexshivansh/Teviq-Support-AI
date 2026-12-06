-- Grace usage has already consumed prepaid credit. When a late renewal is
-- verified, do not also deduct those funded events from the new allowance.
create or replace function public.record_subscription_usage_cycle(p_subscription uuid,p_payment text default null)
returns uuid language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype;
 payment public.billing_subscription_payments%rowtype;
 cycle_start timestamptz; cycle_end timestamptz;
 allowance bigint; legacy_usage bigint; current_id uuid; kind text;
begin
 select * into strict s from public.billing_subscriptions where id=p_subscription for update;
 if p_payment is null then
   if s.access_started_at is null then raise exception 'Trial authorization not recorded'; end if;
   cycle_start:=s.access_started_at;
   cycle_end:=least(s.trial_ends_at,s.access_started_at+interval '72 hours');
   kind:='trial';
 else
   select * into strict payment from public.billing_subscription_payments
     where subscription_id=p_subscription and payment_id=p_payment;
   cycle_start:=payment.period_start; cycle_end:=payment.period_end; kind:='paid';
 end if;
 allowance:=public.subscription_token_allowance(s.plan_version,p_payment is null);
 if allowance is null then raise exception 'Unknown plan version'; end if;
 if cycle_start>=cycle_end then raise exception 'Invalid cycle period'; end if;
 select id into current_id from public.ai_usage_cycles
   where brand_id=s.brand_id and period_start=cycle_start for update;
 if found then
   if not exists(select 1 from public.ai_usage_cycles where id=current_id
     and period_end=cycle_end and cycle_kind=kind
     and source_payment_id is not distinct from p_payment) then
     raise exception 'Conflicting cycle';
   end if;
   return current_id;
 end if;
 select coalesce(sum(coalesce(e.total_tokens,e.reserved_tokens)),0) into legacy_usage
   from public.ai_usage_events e where e.brand_id=s.brand_id
   and e.created_at>=cycle_start and e.created_at<cycle_end
   and not exists(select 1 from public.ai_wallet_reservations w where w.id=e.id);
 current_id:=gen_random_uuid();
 insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,
   included_allowance,included_used,legacy_overage_tokens,cycle_kind,source_payment_id)
 values(current_id,s.brand_id,s.id,cycle_start,cycle_end,allowance,
   least(legacy_usage,allowance),greatest(legacy_usage-allowance,0),kind,p_payment);
 return current_id;
end $$;
revoke all on function public.record_subscription_usage_cycle(uuid,text) from public,anon,authenticated;
grant execute on function public.record_subscription_usage_cycle(uuid,text) to service_role;
