-- Run with the signed paid/grace fixture and the empty staging routing slot.
do $native_meta_runtime$
declare
  brand constant text := 'regional-admission-native';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  exact_reply constant text := 'Your verified answer.';
  signature constant text := 'public.begin_staged_regional_meta_call(text,text,bigint,uuid,uuid,text,integer,integer)';
  other_brand constant text := 'legacy-delivery-native';
  retry_actor constant text := 'user_NativeLegacyFenceOwner';
  inbox_id bigint;
  processing_id bigint;
  ready_id bigint;
  sent_id bigint;
  other_id bigint;
  target_scope uuid;
  other_scope uuid;
  scope_state text;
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
  insert into public.brands(id,brand_name,brand_category,support_language)
    values(other_brand,'Legacy delivery fixture','Software','English');
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values(retry_actor,'platform_owner','active','fixture','fixture',statement_timestamp()-interval '1 minute');
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,expires_at)
    values(retry_actor,brand,'fixture','fixture',statement_timestamp()+interval '5 minutes') returning id into target_scope;
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,expires_at)
    values(retry_actor,other_brand,'fixture','fixture',statement_timestamp()+interval '5 minutes') returning id into other_scope;
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,
    event_at,status,worker_id,lease_until)
  select 'whatsapp','legacy-fence',fixture.message_id,fixture.brand_id,'fixture','Fixture message',
    now(),fixture.status,worker,now()+interval '5 minutes'
  from (values('processing',brand,'processing'),('ready',brand,'ready'),
    ('in-flight',brand,'sending'),('other',other_brand,'processing')) fixture(message_id,brand_id,status);
  select id into strict processing_id from public.channel_message_inbox where account_id='legacy-fence' and message_id='processing';
  select id into strict ready_id from public.channel_message_inbox where account_id='legacy-fence' and message_id='ready';
  select id into strict sent_id from public.channel_message_inbox where account_id='legacy-fence' and message_id='in-flight';
  select id into strict other_id from public.channel_message_inbox where account_id='legacy-fence' and message_id='other';
  update public.channel_message_inbox set reply='Legacy draft',platform_retry_actor_id=retry_actor,
      platform_retry_scope_id=target_scope where id=ready_id;

  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','qa-stage-meta')
    is distinct from 'assigned'
  then raise exception 'Could not assign the exact synthetic staging workspace'; end if;

  foreach scope_state in array array['enabled','paused'] loop
    if scope_state='paused' and
      teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'paused','qa-stage-meta-pause')
        is distinct from 'state_changed'
    then raise exception 'Could not pause the legacy delivery fence fixture'; end if;

    if public.transition_channel_message(processing_id,worker,'ready','legacy draft')
      or public.transition_channel_message(ready_id,worker,'sending')
      or public.authorize_platform_retry_send(ready_id,worker,false,true) is not null
      or public.authorize_funded_channel_send(ready_id,worker) is not null
      or not exists (select from public.channel_message_inbox
        where id=ready_id and status='ready' and regional_reservation_id is null)
    then raise exception 'Unmarked historical inbox authorized legacy delivery while %',scope_state; end if;
  end loop;

  if not public.transition_channel_message(sent_id,worker,'sent',null,'legacy-provider-receipt')
    or not public.transition_channel_message(ready_id,worker,'needs_review',null,null,'send_uncertain')
    or not public.transition_channel_message(other_id,worker,'ready','Unaffiliated legacy reply')
  then raise exception 'Legacy receipt, review, or non-target ready transition changed'; end if;
  update public.channel_message_inbox set platform_retry_actor_id=retry_actor,platform_retry_scope_id=other_scope
    where id=other_id;
  if public.authorize_platform_retry_send(other_id,worker,false,true) is null
    or not public.transition_channel_message(other_id,worker,'sent',null,'other-provider-receipt')
  then raise exception 'Non-target scoped retry or receipt confirmation changed'; end if;
  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','qa-stage-meta-resume')
    is distinct from 'state_changed'
  then raise exception 'Could not resume the legacy delivery fence fixture'; end if;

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
