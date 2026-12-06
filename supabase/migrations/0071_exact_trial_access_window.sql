-- Keep the provider's scheduled first debit at 78 hours from setup, while
-- granting exactly 72 hours of AI trial access from verified authorization.
create or replace function public.start_subscription_trial(p_id uuid) returns void
language plpgsql security definer set search_path=public as $$
declare s public.billing_subscriptions%rowtype; access_start timestamptz;
begin
 select * into strict s from public.billing_subscriptions where id=p_id for update;
 perform 1 from public.brands where id=s.brand_id for update;
 if s.provider_status <> 'authenticated' or s.provider_subscription_id is null
    or s.cancel_requested_at is not null or s.cancelled_at is not null
    or s.review_required or s.retry_required or s.trial_ends_at <= now()
    or (s.access_started_at is null and s.trial_ends_at < now()+interval '72 hours') then
   raise exception 'Full trial authorization is not active';
 end if;
 if exists(select 1 from public.ai_trial_limits where brand_id=s.brand_id and access_mode='internal') then
   raise exception 'Existing internal access';
 end if;
 if s.paid_until is not null then return; end if;
 if exists(select 1 from public.ai_trial_limits where brand_id=s.brand_id and access_mode='paid' and ends_at>now()) then
   raise exception 'Existing paid access';
 end if;
 access_start:=coalesce(s.access_started_at,now());
 insert into public.ai_trial_limits(brand_id,enabled,access_mode,no_cap,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
 values(s.brand_id,true,'trial',false,access_start,
   least(s.trial_ends_at,access_start+interval '72 hours'),s.max_calls_per_day,s.max_tokens_per_day)
 on conflict(brand_id) do update set enabled=true,access_mode='trial',no_cap=false,
   starts_at=excluded.starts_at,ends_at=excluded.ends_at,
   max_calls_per_day=excluded.max_calls_per_day,max_tokens_per_day=excluded.max_tokens_per_day;
 update public.billing_subscriptions set access_started_at=access_start where id=p_id;
end $$;
revoke all on function public.start_subscription_trial(uuid) from public,anon,authenticated;
grant execute on function public.start_subscription_trial(uuid) to service_role;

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
 select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) into legacy_usage
   from public.ai_usage_events where brand_id=s.brand_id
   and created_at>=cycle_start and created_at<cycle_end;
 current_id:=gen_random_uuid();
 insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,
   included_allowance,included_used,legacy_overage_tokens,cycle_kind,source_payment_id)
 values(current_id,s.brand_id,s.id,cycle_start,cycle_end,allowance,
   least(legacy_usage,allowance),greatest(legacy_usage-allowance,0),kind,p_payment);
 return current_id;
end $$;
revoke all on function public.record_subscription_usage_cycle(uuid,text) from public,anon,authenticated;
grant execute on function public.record_subscription_usage_cycle(uuid,text) to service_role;
