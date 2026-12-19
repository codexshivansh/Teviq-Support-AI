-- Execute within an isolated staging rollback transaction.
do $$
declare
  brand text := 'qa-mail-delivery-' || gen_random_uuid();
  target uuid := gen_random_uuid();
  provider uuid := gen_random_uuid();
  lease uuid := gen_random_uuid();
  received_at timestamptz := clock_timestamp();
  event_key text := 'msg_' || gen_random_uuid();
begin
  if has_function_privilege('authenticated','public.workspace_member_email_delivery_review(text,uuid)','execute')
     or has_table_privilege('service_role','public.workspace_member_email_delivery_events','select')
  then raise exception 'Delivery evidence is publicly readable'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'QA Mail Delivery','fashion','English',true);
  insert into public.workspace_team_member_audit
    (id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
  values (target,brand,'fixture','user_fixture','active','suspended',now());

  set local role service_role;
  if public.record_workspace_member_email_delivery_event(event_key,provider,'bounced',received_at) <> 'recorded'
  then raise exception 'Early delivery evidence declined'; end if;
  if public.record_workspace_member_email_delivery_event(event_key,provider,'bounced',received_at) <> 'replayed'
     or public.record_workspace_member_email_delivery_event(event_key,provider,'delivered',received_at) <> 'conflict'
  then raise exception 'Delivery replay or conflict mishandled'; end if;
  if public.workspace_member_email_delivery_review(brand,target)->>'deliveryStatus' is not null
  then raise exception 'Unlinked webhook exposed as delivery evidence'; end if;

  if public.claim_workspace_member_email(brand,'user_fixture',lease)->>'id' is distinct from target::text
     or not public.finish_workspace_member_email(target,lease,'accepted',provider)
  then raise exception 'Could not associate provider acceptance'; end if;

  if public.record_workspace_member_email_delivery_event(event_key||'-delay',provider,'delayed',received_at+interval '1 minute') <> 'recorded'
  then raise exception 'Could not retain delayed event'; end if;
  if public.workspace_member_email_delivery_review(brand,target)->>'deliveryStatus' is distinct from 'bounced'
     or public.workspace_member_email_delivery_review(brand||'-foreign',target) is not null
     or public.workspace_member_email_delivery_review(brand,target) ? 'provider_id'
  then raise exception 'Delivery evidence or tenant scope incorrect'; end if;
  reset role;
end $$;
