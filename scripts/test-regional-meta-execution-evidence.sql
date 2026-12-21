-- Exercise exact processing claims against actual connection and handoff tables.
do $regional_meta$
declare
  brand constant text := 'qa-regional-meta-evidence';
  other_brand constant text := 'qa-regional-meta-foreign';
  worker constant uuid := '16bbebec-0000-4000-8000-000000000001';
  operation constant uuid := '16bbebec-0000-4000-8000-000000000002';
  other_worker constant uuid := '16bbebec-0000-4000-8000-000000000003';
  other_operation constant uuid := '16bbebec-0000-4000-8000-000000000004';
  active_wa bigint;
  active_ig bigint;
  lease_deadline constant timestamptz := clock_timestamp()+interval '4 minutes';
  credential_deadline constant timestamptz := clock_timestamp()+interval '3 minutes';
  evidence jsonb;
begin
  if has_function_privilege('service_role',
    'teviq_billing_private.resolve_regional_meta_execution_evidence(text,text,bigint,uuid,uuid)','execute')
    or has_function_privilege('authenticated',
      'teviq_billing_private.resolve_regional_meta_execution_evidence(text,text,bigint,uuid,uuid)','execute')
  then raise exception 'Private Meta evidence is directly app-callable'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Meta Evidence Fixture','test','en',true),(other_brand,'Foreign Fixture','test','en',true);
  insert into public.whatsapp_connections(phone_number_id,brand_id,is_active,access_token_encrypted)
  values ('MetaEvidenceWA',brand,true,'fixture');
  insert into public.instagram_connections(brand_id,instagram_user_id,status,access_token_encrypted,token_expires_at)
  values (brand,'MetaEvidenceIG','active','fixture',credential_deadline);
  insert into public.channel_message_inbox (
    brand_id,channel,account_id,message_id,customer_id,message,event_at,status,worker_id,reply_operation_id,lease_until
  ) values (brand,'whatsapp','MetaEvidenceWA','MetaEvidenceMessageWA','MetaEvidenceCustomer','fixture',now(),
    'processing',worker,operation,lease_deadline) returning id into active_wa;
  insert into public.channel_message_inbox (
    brand_id,channel,account_id,message_id,customer_id,message,event_at,status,worker_id,reply_operation_id,lease_until
  ) values (brand,'instagram','MetaEvidenceIG','MetaEvidenceMessageIG','MetaEvidenceCustomer','fixture',now(),
    'processing',worker,operation,lease_deadline) returning id into active_ig;

  evidence := teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation);
  if evidence is distinct from jsonb_build_object(
      'channel','whatsapp','inboxId',active_wa,'replyOperationId',operation,'executionBefore',lease_deadline)
    or teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'instagram',active_ig,worker,operation)
      is distinct from jsonb_build_object(
        'channel','instagram','inboxId',active_ig,'replyOperationId',operation,'executionBefore',credential_deadline)
    or teviq_billing_private.resolve_regional_meta_execution_evidence(other_brand,'whatsapp',active_wa,worker,operation) is not null
    or teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'instagram',active_wa,worker,operation) is not null
    or teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'widget',active_wa,worker,operation) is not null
    or teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,other_worker,operation) is not null
    or teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,other_operation) is not null
  then raise exception 'Current connected execution evidence was not exact: %',evidence; end if;

  update public.whatsapp_connections set brand_id=other_brand where phone_number_id='MetaEvidenceWA';
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
  then raise exception 'A relinked account continued to authorize the old workspace'; end if;
  update public.whatsapp_connections set brand_id=brand,is_active=false where phone_number_id='MetaEvidenceWA';
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
  then raise exception 'A deactivated connection continued to authorize work'; end if;
  update public.whatsapp_connections set is_active=true where phone_number_id='MetaEvidenceWA';
  update public.instagram_connections set token_expires_at=clock_timestamp() where brand_id=brand;
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'instagram',active_ig,worker,operation) is not null
  then raise exception 'An expired provider credential continued to authorize work'; end if;
  delete from public.instagram_connections where brand_id=brand;
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'instagram',active_ig,worker,operation) is not null
  then raise exception 'A disconnected Instagram account continued to authorize work'; end if;

  perform public.set_conversation_handoff(brand,'whatsapp','MetaEvidenceCustomer','fixture-agent',true);
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
  then raise exception 'AI execution evidence survived a human takeover'; end if;
  perform public.set_conversation_handoff(brand,'whatsapp','MetaEvidenceCustomer','fixture-agent',false);
  update public.channel_message_inbox set event_at=clock_timestamp()-interval '23 hours' where id=active_wa;
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
  then raise exception 'Execution evidence outlived the customer messaging window'; end if;
  update public.channel_message_inbox set event_at=clock_timestamp(),lease_until=clock_timestamp() where id=active_wa;
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
  then raise exception 'Execution evidence outlived the worker lease'; end if;
  update public.channel_message_inbox set lease_until=lease_deadline,status='ready',reply='saved reply' where id=active_wa;
  if teviq_billing_private.resolve_regional_meta_execution_evidence(brand,'whatsapp',active_wa,worker,operation) is not null
    or exists (select from public.ai_usage_events where brand_id=brand)
  then raise exception 'The helper enabled a second generation or wrote usage'; end if;
end;
$regional_meta$;
