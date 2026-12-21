-- The native fixture has one signed grace cycle and a current WhatsApp claim.
-- The two rail cases run separately against the same exact reservation IDs.
do $regional_meta_delivery$
declare
  brand constant text := 'regional-admission-native';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  restored_worker constant uuid := 'beef0000-0000-4000-8000-000000000015';
  operation constant uuid := 'beef0000-0000-4000-8000-000000000021';
  reservation constant uuid := 'beef0000-0000-4000-8000-000000000001';
  exact_reply constant text := 'Here is your confirmed reply.';
  rail text;
  retry_scope uuid;
  event public.channel_message_inbox%rowtype;
  dispatch uuid;
  claim jsonb;
  outcome text;
begin
  if has_function_privilege('service_role',
      'teviq_billing_private.claim_regional_meta_reply_send(text,uuid,uuid,uuid)','execute')
    or has_function_privilege('authenticated',
      'teviq_billing_private.publish_regional_meta_reply(text,uuid,uuid,uuid,text)','execute')
    or has_table_privilege('anon','teviq_billing_private.regional_meta_reply_proofs','select')
  then raise exception 'Regional reply proof or delivery is directly callable'; end if;

  select * into strict event from public.channel_message_inbox where reply_operation_id=operation;
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values('user_NativeDeliveryOwner','platform_owner','active','fixture','fixture',clock_timestamp()-interval '1 minute');
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,expires_at)
    values('user_NativeDeliveryOwner',brand,'fixture','fixture',clock_timestamp()+interval '5 minutes')
    returning id into retry_scope;

  foreach rail in array array['prepaid_grace','paid_included'] loop
    begin
      if rail='paid_included' then
        update teviq_billing_private.regional_paid_cycles
          set period_end=period_start+interval '31 days' where payment_id='pay_AdmissionNative';
        outcome := teviq_billing_private.admit_regional_meta_paid_included(
          reservation,brand,'USD','whatsapp','fixture',7000,20000,event.id,worker,operation);
        dispatch := (teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)
          ->>'dispatchId')::uuid;
      else
        outcome := teviq_billing_private.admit_regional_meta_prepaid_grace(
          reservation,brand,'USD','whatsapp','fixture',7000,20000,event.id,worker,operation);
        dispatch := (teviq_billing_private.claim_regional_groq_dispatch(brand,reservation,worker)->>'dispatchId')::uuid;
      end if;
      if outcome is distinct from 'reserved' or dispatch is null
        or (select regional_reservation_id from public.channel_message_inbox where id=event.id) is distinct from reservation
        or public.transition_channel_message(event.id,worker,'ready','unbound reply')
      then raise exception 'Sealed regional inbox did not exclude ordinary ready transition for %',rail; end if;

      if teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,exact_reply)
        is distinct from 'publication_unavailable'
        or teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
          'req_replyUnknown',null,502,null,null,null,null,null,exact_reply) is distinct from 'recovery_required'
        or exists (select from teviq_billing_private.regional_meta_reply_proofs where reservation_id=reservation)
      then raise exception 'The unverified receipt bound reply text'; end if;

      begin
        if teviq_billing_private.record_regional_groq_receipt(brand,reservation,worker,dispatch,
            'req_replyOld','chatcmpl-replyOld',200,1,1,2,'fixture',0) is distinct from 'recorded'
          or teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
            'req_replyOld','chatcmpl-replyOld',200,1,1,2,'fixture',0,exact_reply) is distinct from 'reply_proof_unavailable'
        then raise exception 'Historical numeric evidence was retroactively bound'; end if;
        raise exception using errcode='RMR02',message='reset_numeric_fixture';
      exception when sqlstate 'RMR02' then null;
      end;

      if teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,restored_worker,dispatch,
          'req_replyExact','chatcmpl-replyExact',200,1,1,2,'fixture',0,exact_reply) is distinct from 'dispatch_unavailable'
        or teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
          'req_replyExact','chatcmpl-replyExact',200,1,1,2,'fixture',0,exact_reply) is distinct from 'recorded'
        or teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
          'req_replyExact','chatcmpl-replyExact',200,1,1,2,'fixture',0,exact_reply) is distinct from 'already_recorded'
        or teviq_billing_private.record_regional_groq_meta_reply_receipt(brand,reservation,worker,dispatch,
          'req_replyExact','chatcmpl-replyExact',200,1,1,2,'fixture',0,'Changed answer.') is distinct from 'reply_conflict'
        or teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,exact_reply)
          is distinct from 'publication_unavailable'
      then raise exception 'Receipt ownership, replay or unpaid publication failed'; end if;

      if rail='paid_included' then
        outcome := teviq_billing_private.settle_regional_paid_included_usage(brand,reservation,dispatch);
      else
        outcome := teviq_billing_private.settle_regional_groq_usage(brand,reservation,dispatch);
      end if;
      if outcome is distinct from 'settled'
        or teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,'Changed answer.')
          is distinct from 'reply_conflict'
        or teviq_billing_private.publish_regional_meta_reply(brand,reservation,worker,dispatch,exact_reply)
          is distinct from 'published'
        or public.transition_channel_message(event.id,worker,'sending')
        or public.authorize_funded_channel_send(event.id,worker) is not null
        or public.authorize_platform_retry_send(event.id,worker,false,true) is not null
      then raise exception 'Verified publication, exact reply or legacy send fence failed for %',rail; end if;

      update public.channel_message_inbox
        set platform_retry_scope_id=retry_scope,platform_retry_actor_id='user_NativeDeliveryOwner' where id=event.id;
      if public.authorize_platform_retry_send(event.id,worker,false,true) is not null
        or teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,worker,dispatch)->>'status'
          is distinct from 'send_unavailable'
      then raise exception 'An alternate platform retry could bypass the regional fence'; end if;
      update public.channel_message_inbox
        set platform_retry_scope_id=null,platform_retry_actor_id=null,worker_id=restored_worker where id=event.id;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'A previous worker could send'; end if;

      update public.channel_message_inbox set reply='Changed saved answer.' where id=event.id;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'An edited saved reply could send'; end if;
      update public.channel_message_inbox set reply=exact_reply,event_at=clock_timestamp()-interval '23 hours'
        where id=event.id;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'Expired send window was accepted'; end if;
      update public.channel_message_inbox set event_at=event.event_at where id=event.id;

      insert into public.conversation_handoffs (brand_id,channel,customer_id,paused)
        values(brand,'whatsapp',event.customer_id,true);
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'Human takeover was bypassed'; end if;
      delete from public.conversation_handoffs where (brand_id,channel,customer_id)=(brand,'whatsapp',event.customer_id);

      update public.whatsapp_connections set is_active=false where phone_number_id=event.account_id;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'Revoked connection could send'; end if;
      update public.whatsapp_connections set is_active=true where phone_number_id=event.account_id;

      update teviq_billing_private.regional_paid_mandates set revoked_at=clock_timestamp() where brand_id=brand;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
        is distinct from 'send_unavailable' then raise exception 'Revoked paid authority could send'; end if;
      update teviq_billing_private.regional_paid_mandates set revoked_at=null where brand_id=brand;

      claim := teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch);
      if claim->>'status' is distinct from 'claimed' or claim->>'reply' is distinct from exact_reply
        or (claim->>'sendBefore')::timestamptz>event.lease_until
      then raise exception 'A current worker could not claim its exact reply for %',rail; end if;

      if not public.transition_channel_message(event.id,restored_worker,'needs_review',null,null,'send_uncertain')
      then raise exception 'Ambiguous delivery did not retain review path'; end if;
      update public.channel_message_inbox set status='ready' where id=event.id;
      if teviq_billing_private.claim_regional_meta_reply_send(brand,reservation,restored_worker,dispatch)->>'status'
          is distinct from 'send_unavailable' or public.transition_channel_message(event.id,restored_worker,'sending')
      then raise exception 'A reopened uncertain delivery could claim again'; end if;

      delete from public.channel_message_inbox where id=event.id;
      if exists (select from teviq_billing_private.regional_meta_reply_proofs where reservation_id=reservation)
        or not exists (select from teviq_billing_private.regional_groq_receipts where reservation_id=reservation)
      then raise exception 'Inbox erasure did not separate reply and financial evidence'; end if;

      raise exception using errcode='RMR01',message='restore_delivery_fixture';
    exception when sqlstate 'RMR01' then null;
    end;
  end loop;

  if not public.transition_channel_message(event.id,worker,'ready','legacy reply')
  then raise exception 'Unaffiliated legacy ready transition changed'; end if;
  update public.channel_message_inbox
    set platform_retry_scope_id=retry_scope,platform_retry_actor_id='user_NativeDeliveryOwner' where id=event.id;
  if public.authorize_platform_retry_send(event.id,worker,false,true) is null
    or not public.transition_channel_message(event.id,worker,'sent',null,'legacy-provider-receipt')
  then raise exception 'Existing nonregional platform retry or sent transition changed'; end if;
end;
$regional_meta_delivery$;
