-- Run with the signed paid/grace fixture and the empty staging routing slot.
do $native_meta_runtime$
declare
  brand constant text := 'regional-admission-native';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  exact_reply constant text := 'Your verified answer.';
  signature constant text := 'public.begin_staged_regional_meta_call(text,text,bigint,uuid,uuid,text,integer,integer)';
  inbox_id bigint;
  mode text;
  claimed jsonb;
  attempt uuid;
  result text;
begin
  if not has_function_privilege('service_role',signature,'execute')
    or has_function_privilege('anon',signature,'execute')
    or has_function_privilege('authenticated',signature,'execute')
  then raise exception 'The staging regional entry is outside the trusted service boundary'; end if;
  select id into strict inbox_id from public.channel_message_inbox
    where brand_id=brand and reply_operation_id=operation and worker_id=worker;
  if public.read_staged_regional_meta_route(brand) is not null
    or public.begin_staged_regional_meta_call(brand,'whatsapp',inbox_id,worker,operation,'fixture',1000,20000)->>'status'
      is distinct from 'routing_unavailable'
  then raise exception 'An unassigned workspace entered the regional runtime'; end if;
  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','qa-stage-meta')
    is distinct from 'assigned'
  then raise exception 'Could not assign the exact synthetic staging workspace'; end if;

  foreach mode in array array['prepaid_grace','paid_included'] loop
    begin
      if mode='paid_included' then
        update teviq_billing_private.regional_paid_cycles set period_end=period_start+interval '31 days'
          where payment_id='pay_AdmissionNative';
      end if;
      if public.begin_staged_regional_meta_call(brand,'widget',inbox_id,worker,operation,'fixture',1000,20000)->>'status'
        is distinct from 'routing_unavailable'
        or public.begin_staged_regional_meta_call(brand,'whatsapp',inbox_id,gen_random_uuid(),operation,'fixture',1000,20000)->>'status'
        is distinct from 'execution_ineligible'
        or exists (select from public.ai_usage_events where id=operation)
      then raise exception 'Unsupported channel or wrong worker created a regional hold'; end if;

      claimed := public.begin_staged_regional_meta_call(brand,'whatsapp',inbox_id,worker,operation,'fixture',1000,20000);
      attempt := (claimed->>'dispatchId')::uuid;
      if claimed->>'status' is distinct from 'claimed' or claimed->>'reservationId' is distinct from operation::text
        or attempt is null or (select funding_mode from teviq_billing_private.regional_funded_admissions
          where reservation_id=operation) is distinct from mode
      then raise exception 'Exact enrolled request failed to claim %: %',mode,claimed; end if;
      if public.begin_staged_regional_meta_call(brand,'whatsapp',inbox_id,worker,operation,'fixture',1000,20000)->>'status'
        is distinct from 'recover_only'
      then raise exception 'A lost first response could start a second dispatch'; end if;
      if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'paused','qa-stage-pause')
        is distinct from 'state_changed'
        or public.publish_staged_regional_meta_reply(brand,operation,worker,attempt,exact_reply)
          is distinct from 'publication_unavailable'
      then raise exception 'Paused routing attempted publication'; end if;
      result := public.finalize_staged_regional_meta_call(brand,operation,worker,attempt,'req_runtimeNative',
        'chatcmpl-runtimeNative',200,47,3,50,null,null,exact_reply);
      if result is distinct from 'settled' then raise exception 'Exact late receipt failed to settle %: %',mode,result; end if;
      result := public.finalize_staged_regional_meta_call(brand,operation,worker,attempt,'req_runtimeNative',
        'chatcmpl-runtimeNative',200,47,3,50,null,null,exact_reply);
      if result is distinct from 'already_settled' then raise exception 'Receipt replay was not exact: %',result; end if;
      if public.publish_staged_regional_meta_reply(brand,operation,worker,attempt,exact_reply)
        is distinct from 'publication_unavailable'
      then raise exception 'Paused routing published a settled receipt'; end if;
      if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','qa-stage-resume')
        is distinct from 'state_changed'
      then raise exception 'Same exact scope could not resume'; end if;
      result := public.publish_staged_regional_meta_reply(brand,operation,worker,attempt,'Altered reply');
      if result is distinct from 'reply_conflict' then raise exception 'An unproven reply was publishable: %',result; end if;
      result := public.publish_staged_regional_meta_reply(brand,operation,worker,attempt,exact_reply);
      if result is distinct from 'published' then raise exception 'Exact reply could not publish: %',result; end if;
      claimed := public.claim_staged_regional_meta_send(brand,inbox_id,worker,operation);
      if claimed->>'status' is distinct from 'claimed' or claimed->>'reply' is distinct from exact_reply
        or public.claim_staged_regional_meta_send(brand,inbox_id,worker,operation)->>'status' is distinct from 'send_unavailable'
        or exists (select from public.ai_wallet_reservations where id=operation)
      then raise exception 'Final send leaked, could repeat, or used legacy funding: %',claimed; end if;
      raise exception using errcode='TRQ02',message='restore synthetic regional mode';
    exception when sqlstate 'TRQ02' then null;
    end;
  end loop;
end;
$native_meta_runtime$;
