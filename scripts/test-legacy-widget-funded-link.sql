-- Run in a disposable staging rollback. No hosted or provider inputs.
do $legacy_link$
declare
  brand constant text := 'qa-legacy-widget-funding-link';
  foreign_brand constant text := 'qa-legacy-widget-funding-link-other';
  expiration constant timestamptz := clock_timestamp()+interval '1 hour';
  customer constant text := 'widget_99000000-0000-4000-8000-000000000001';
  cycle_id constant uuid := gen_random_uuid();
  reservation constant uuid := gen_random_uuid();
  foreign_reservation constant uuid := gen_random_uuid();
  operation uuid;
  other_operation uuid;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Legacy linkage QA','Software','English',true),
           (foreign_brand,'Legacy linkage control','Software','English',true);
  insert into public.ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at,
    max_calls_per_day,max_tokens_per_day)
    values (brand,true,'paid',clock_timestamp()-interval '1 hour',expiration,10,10000);
  insert into public.ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance,cycle_kind)
    values (cycle_id,brand,clock_timestamp()-interval '1 hour',expiration,10000,'paid');

  operation := (public.claim_widget_chat_operation(brand,customer,gen_random_uuid(),repeat('a',64),expiration)->>'id')::uuid;
  other_operation := (public.claim_widget_chat_operation(foreign_brand,customer,gen_random_uuid(),repeat('b',64),expiration)->>'id')::uuid;
  if operation is null or other_operation is null then raise exception 'Could not create scoped Website operations'; end if;

  if public.reserve_funded_chat_usage(reservation,brand,'widget','fixture',100,10000000,199000000,operation,'customer',1)
      is distinct from 'allowed'
  then raise exception 'Legacy fund reservation was denied'; end if;
  if public.reserve_funded_chat_usage(gen_random_uuid(),brand,'widget','fixture',100,10000000,199000000,operation,'customer',1)
      is distinct from 'duplicate'
  then raise exception 'Legacy replay created another billing reservation'; end if;

  if public.settle_funded_groq_usage(reservation,30,7,37,'req_IndiaLinkFixture','chatcmpl-IndiaLinkFixture',200)
      is distinct from 'settled'
  then raise exception 'Exact synthetic receipt did not settle'; end if;
  if not exists(select from public.ai_wallet_reservations r join public.ai_groq_request_receipts receipt
      on receipt.reservation_id=r.id
    where r.id=reservation and r.chat_operation_id=operation and r.chat_origin='customer' and r.chat_attempt=1
      and r.purchased_units_reserved is null and r.status='settled' and r.actual_tokens=37
      and r.included_tokens_used=37 and r.prepaid_tokens_used=0 and r.credit_spent_subpaise=0
      and receipt.total_tokens=37 and receipt.http_status=200)
  then raise exception 'Legacy included-first settlement lacked its exact Website operation'; end if;

  if public.reserve_funded_chat_usage(foreign_reservation,brand,'widget','fixture',100,10000000,199000000,other_operation,'customer',1)
      is distinct from 'allowed'
  then raise exception 'The existing unmatched-operation reservation behavior changed'; end if;
  if exists(select from public.ai_wallet_reservations where id=foreign_reservation and chat_operation_id is not null)
    or has_function_privilege('authenticated','public.reserve_funded_chat_usage(uuid,text,text,text,integer,integer,bigint,uuid,text,integer)','execute')
  then raise exception 'Wrong-workspace operation got linked or trusted RPC access broadened'; end if;
end;
$legacy_link$;
