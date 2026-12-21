-- Continues the atomic Meta admission fixture without a legacy wallet hold.
do $sealed_groq$
declare
  brand constant text := 'qa-regional-contract-global';
  worker constant uuid := '87cda4cb-0000-4000-8000-000000000001';
  reservation constant uuid := '87cda4cb-0000-4000-8000-000000000005';
  historical_legacy constant uuid := '87cda4cb-0000-4000-8000-000000000008';
  inbox bigint;
  lease timestamptz;
  claimed jsonb;
  safety_before timestamptz;
  paid_cap_before timestamptz;
  attempt uuid;
  paid_cycle teviq_billing_private.regional_paid_cycles%rowtype;
  admitted_day date;
  daily_calls integer;
  daily_tokens integer;
begin
  if has_function_privilege('service_role','teviq_billing_private.claim_regional_groq_dispatch(text,uuid,uuid)','execute')
    or has_function_privilege('authenticated',
      'teviq_billing_private.record_regional_groq_receipt(text,uuid,uuid,uuid,text,text,integer,integer,integer,integer,text,integer)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_groq_dispatches','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_groq_receipts','select,insert,update,delete')
  then raise exception 'Regional dispatch or receipts are directly accessible to app roles'; end if;

  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,gen_random_uuid(),
      'req_validRegional','chatcmpl-validRegional',200,1,0,1,null,null) is distinct from 'dispatch_unavailable'
    or teviq_billing_private.claim_regional_groq_dispatch('foreign',reservation,worker)->>'status'
      is distinct from 'dispatch_unavailable'
    or teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,gen_random_uuid())->>'status'
      is distinct from 'dispatch_unavailable'
  then raise exception 'A guessed attempt or mismatched worker bypassed the sealed admission'; end if;

  select admission.inbox_id,claim.lease_until into strict inbox,lease
    from teviq_billing_private.regional_funded_admissions admission
    join public.channel_message_inbox claim on claim.id=admission.inbox_id
    where admission.reservation_id=reservation;
  update public.channel_message_inbox set lease_until=clock_timestamp()-interval '1 second' where id=inbox;
  if teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'status'
    is distinct from 'dispatch_unavailable'
  then raise exception 'An expired lease authorized a new dispatch'; end if;
  update public.channel_message_inbox set lease_until=lease where id=inbox;

  select cycle.* into strict paid_cycle
    from teviq_billing_private.regional_funded_admissions admission
    join teviq_billing_private.regional_paid_cycles cycle on cycle.payment_id=admission.paid_cycle_payment_id
    where admission.reservation_id=reservation;
  select usage_day into strict admitted_day from public.ai_usage_events where id=reservation;
  select count(*)::integer,sum(coalesce(event.total_tokens,event.reserved_tokens))::integer
    into daily_calls,daily_tokens from public.ai_usage_events event where event.brand_id=brand and event.usage_day=admitted_day;
  insert into public.ai_trial_limits(brand_id,enabled,access_mode,no_cap,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
  values (brand,true,'paid',false,paid_cycle.period_start,paid_cycle.period_end,daily_calls-1,daily_tokens);
  if teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'status'
    is distinct from 'dispatch_unavailable'
  then raise exception 'A newly tightened daily call limit allowed dispatch'; end if;
  update public.ai_trial_limits set max_calls_per_day=daily_calls,max_tokens_per_day=daily_tokens-1 where brand_id=brand;
  if teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'status'
    is distinct from 'dispatch_unavailable'
    or exists (select from teviq_billing_private.regional_groq_dispatches where reservation_id=reservation)
  then raise exception 'A newly tightened daily token limit allowed dispatch or persisted a claim'; end if;
  update public.ai_trial_limits set max_tokens_per_day=daily_tokens where brand_id=brand;
  -- Both limits are exactly consumed, including the existing reservation.
  select (usage.usage_day+1)::timestamp at time zone 'Asia/Kolkata',
    (((admission.admitted_at at time zone policy.business_timezone)::date+1)::timestamp at time zone policy.business_timezone)
    into strict safety_before,paid_cap_before
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events usage on usage.id=admission.reservation_id
    join teviq_billing_private.regional_paid_usage_cap_policies policy on policy.request_id=admission.cap_policy_request_id
    where admission.reservation_id=reservation and policy.daily_cap_subminor is not null;
  claimed := teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker);
  if claimed->>'status' is distinct from 'claimed' or claimed->>'dispatchId' is null
    or claimed->>'dispatchBefore' is null or (claimed->>'dispatchBefore')::timestamptz>least(lease,safety_before,paid_cap_before)
    or teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)
      is distinct from '{"status":"recover_only"}'::jsonb
    or teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,gen_random_uuid())
      is distinct from '{"status":"dispatch_unavailable"}'::jsonb
  then raise exception 'Dispatch did not bind one attempt with a fenced deadline: %',claimed; end if;
  attempt := (claimed->>'dispatchId')::uuid;

  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,gen_random_uuid(),attempt,
      'req_validRegional','chatcmpl-validRegional',200,1,0,1,null,null) is distinct from 'dispatch_unavailable'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_unknownRegional',null,502,null,null,null,null,null) is distinct from 'recovery_required'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_validRegional','chatcmpl-validRegional',200,1,1,1,null,null) is distinct from 'invalid_receipt'
  then raise exception 'Receipt proof did not require an exact dispatch and complete usage'; end if;
  if exists (select from teviq_billing_private.groq_receipt_identities where reservation_id=reservation)
    or exists (select from teviq_billing_private.regional_groq_receipts where reservation_id=reservation)
  then raise exception 'An unknown outcome created definitive completion evidence'; end if;

  -- The existing funded Groq suite verifies real legacy bootstrap and trigger
  -- behavior. Seed only a cross-rail identity here, without a wallet hold.
  insert into teviq_billing_private.groq_receipt_identities values
    (historical_legacy,'legacy_wallet','req_legacyCollision','chatcmpl-legacyCollision');
  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_legacyCollision','chatcmpl-validRegional',200,1,0,1,null,null) is distinct from 'receipt_conflict'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_validRegional','chatcmpl-legacyCollision',200,1,0,1,null,null) is distinct from 'receipt_conflict'
  then raise exception 'The regional writer reused an opaque legacy identity'; end if;

  begin
    if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
        'req_overCeiling','chatcmpl-overCeiling',200,1,1,2,null,null) is distinct from 'over_ceiling'
      or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
        'req_overCeiling','chatcmpl-overCeiling',200,1,1,2,null,null) is distinct from 'over_ceiling'
    then raise exception 'Over-ceiling evidence was lost or accepted as normal usage'; end if;
    if not exists (select from teviq_billing_private.regional_groq_receipts
      where reservation_id=reservation and over_ceiling and total_tokens=2)
    then raise exception 'The over-ceiling observation was not recorded for review'; end if;
    raise exception using errcode='TRP02',message='rollback the over-ceiling fixture';
  exception when sqlstate 'TRP02' then null;
  end;

  -- Inbox retention or access loss after dispatch must not erase a response
  -- from that exact existing attempt or authorize another provider call.
  delete from public.channel_message_inbox where id=inbox;
  if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_validRegional','chatcmpl-validRegional',200,1,0,1,'model-fixture',0) is distinct from 'recorded'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_validRegional','chatcmpl-validRegional',200,1,0,1,'model-fixture',0) is distinct from 'already_recorded'
    or teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,attempt,
      'req_changedRegional','chatcmpl-validRegional',200,1,0,1,'model-fixture',0) is distinct from 'receipt_conflict'
  then raise exception 'Receipt identity did not survive late response, exact replay or attempted mutation'; end if;
  if not exists (select from teviq_billing_private.groq_receipt_identities
      where reservation_id=reservation and funding_rail='regional' and provider_request_id='req_validRegional'
        and completion_id='chatcmpl-validRegional')
    or (select status from public.ai_usage_events where id=reservation) is distinct from 'reserved'
    or not exists (select from teviq_billing_private.regional_prepaid_allocations
      where reservation_id=reservation and held_tokens=1 and finalized_at is null)
    or exists (select from public.ai_wallet_reservations where id=reservation)
  then raise exception 'Receipt did not claim the exact IDs atomically or changed financial state'; end if;
end;
$sealed_groq$;
