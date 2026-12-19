-- Run in an isolated rollback transaction.
do $$
declare
  brand text := 'qa-review-reply-' || gen_random_uuid();
  foreign_brand text := brand || '-foreign';
  manager text := brand || '-manager';
  teammate text := brand || '-teammate';
  agent text := brand || '-agent';
  ig_event bigint;
  wa_event bigint;
  ig_request uuid := gen_random_uuid();
  wa_request uuid := gen_random_uuid();
  content_hash text := repeat('a', 64);
  reason text := 'Reviewed synthetic provider outcome.';
begin
  insert into public.brands(id, brand_name, brand_category, support_language, is_active)
  values (brand,'QA review reply','fashion','English',true), (foreign_brand,'Unrelated workspace','fashion','English',true);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,manager,'manager','active'), (brand,teammate,'admin','active'),
    (brand,agent,'agent','active'), (foreign_brand,manager,'manager','active');
  insert into public.chat_logs(brand_id,customer_id,channel,message)
  values (brand,'ig-customer','instagram','Instagram review'), (brand,'wa-customer','whatsapp','WhatsApp review');
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status)
  values ('instagram',brand,brand,brand,'ig-customer','Instagram review',now(),'needs_review')
  returning id into ig_event;
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status)
  values ('whatsapp',brand,brand,brand,'wa-customer','WhatsApp review',now(),'needs_review')
  returning id into wa_event;

  set local role service_role;
  if public.claim_workspace_delivery_review_reply(foreign_brand,'instagram','ig-customer',manager,ig_request,content_hash,ig_event,brand)->>'status' is distinct from 'review_state_changed'
    or public.claim_workspace_delivery_review_reply(brand,'instagram','another-customer',manager,ig_request,content_hash,ig_event,brand)->>'status' is distinct from 'review_state_changed'
    or public.claim_workspace_delivery_review_reply(brand,'whatsapp','ig-customer',manager,ig_request,content_hash,ig_event,brand)->>'status' is distinct from 'review_state_changed'
    or public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',manager,ig_request,content_hash,ig_event,foreign_brand)->>'status' is distinct from 'review_state_changed'
    or public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',agent,ig_request,content_hash,ig_event,brand) is not null
  then raise exception 'Review reply scope mismatch was accepted'; end if;

  if public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',manager,ig_request,content_hash,ig_event,brand)->>'status' is distinct from 'claimed'
  then raise exception 'Valid review reply did not reserve dispatch'; end if;
  if public.resolve_workspace_channel_message(ig_event,brand,teammate,reason) is distinct from 'reply_dispatching'
    or public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',teammate,gen_random_uuid(),content_hash,ig_event,brand)->>'status' is distinct from 'review_reply_already_attempted'
    or public.claim_workspace_delivery_review_reply(brand,'whatsapp','wa-customer',manager,ig_request,content_hash,wa_event,brand)->>'status' is distinct from 'request_conflict'
  then raise exception 'Review event or request could be reused during dispatch'; end if;

  if not public.finish_workspace_manual_reply(brand,ig_request,manager,'ig-receipt','Verified QA reply')
    or not public.finish_workspace_manual_reply(brand,ig_request,manager,'ig-receipt','Verified QA reply')
  then raise exception 'Reply finalization or exact replay failed'; end if;
  if public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',manager,gen_random_uuid(),content_hash,ig_event,brand) is distinct from
    '{"status":"accepted","messageId":"ig-receipt"}'::jsonb
  then raise exception 'A reload did not return the already-accepted reply'; end if;

  if public.resolve_workspace_channel_message(ig_event,brand,teammate,reason) is distinct from 'resolved'
  then raise exception 'A completed reply prevented resolution'; end if;
  if public.claim_workspace_delivery_review_reply(brand,'instagram','ig-customer',manager,gen_random_uuid(),content_hash,ig_event,brand)->>'status' is distinct from 'review_state_changed'
  then raise exception 'A resolved event still allowed a send'; end if;

  if public.claim_workspace_delivery_review_reply(brand,'whatsapp','wa-customer',manager,wa_request,content_hash,wa_event,brand)->>'status' is distinct from 'claimed'
    or not public.finish_workspace_manual_reply(brand,wa_request,manager,null,null)
  then raise exception 'Could not record an uncertain outcome'; end if;
  if public.claim_workspace_delivery_review_reply(brand,'whatsapp','wa-customer',manager,gen_random_uuid(),content_hash,wa_event,brand)->>'status' is distinct from 'uncertain'
    or public.claim_workspace_delivery_review_reply(brand,'whatsapp','wa-customer',manager,gen_random_uuid(),repeat('b',64),wa_event,brand)->>'status' is distinct from 'review_reply_already_attempted'
  then raise exception 'An uncertain dispatch could run again'; end if;
  reset role;

  if (select count(*) from public.chat_logs l where l.brand_id = brand and l.provider_message_id='ig-receipt'
        and l.actor_user_id = manager) <> 1
    or (select count(*) from public.workspace_manual_reply_reservations r where r.brand_id = brand) <> 2
    or has_function_privilege('authenticated','public.claim_workspace_delivery_review_reply(text,text,text,text,uuid,text,bigint,text)','execute')
    or has_function_privilege('anon','public.claim_workspace_delivery_review_reply(text,text,text,text,uuid,text,bigint,text)','execute')
  then raise exception 'Unexpected attribution, dispatch reservations or client grants'; end if;
end;
$$;
