do $$
declare
  workspace text := 'qa-member-email-binding-' || gen_random_uuid();
  member text := 'qa-member';
  outbox_id uuid := gen_random_uuid();
  provider_id uuid := gen_random_uuid();
  webhook text := 'msg_' || gen_random_uuid();
  lease_id uuid := gen_random_uuid();
  destination text := 'delivered+original@resend.dev';
  next_destination text := 'bounced+rotated@resend.dev';
  received_at timestamptz := clock_timestamp();
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (workspace,'Email callback binding QA','fashion','English',true);
  insert into public.workspace_team_member_audit(id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
    values (outbox_id,workspace,'qa-owner',member,'active','suspended',received_at);

  if has_function_privilege('authenticated','public.bind_workspace_member_email_recipient(text,text,uuid,uuid,text)','execute')
    or has_function_privilege('anon','public.record_tagged_workspace_member_email_delivery(uuid,text,text,uuid,text,timestamptz)','execute')
  then raise exception 'Browser roles must not be able to bind callbacks'; end if;

  set local role service_role;
  if (public.claim_workspace_member_email(workspace,member,lease_id)->>'id') is distinct from outbox_id::text
  then raise exception 'Could not claim the test outbox event'; end if;
  if public.bind_workspace_member_email_recipient(workspace,member,outbox_id,gen_random_uuid(),destination)
    or public.bind_workspace_member_email_recipient(workspace,member,outbox_id,lease_id,'outside@example.invalid')
    or not public.bind_workspace_member_email_recipient(workspace,member,outbox_id,lease_id,destination)
    or not public.bind_workspace_member_email_recipient(workspace,member,outbox_id,lease_id,destination)
    or public.bind_workspace_member_email_recipient(workspace,member,outbox_id,lease_id,next_destination)
  then raise exception 'A send must stay bound to its original simulator destination and lease'; end if;

  if public.record_tagged_workspace_member_email_delivery(gen_random_uuid(),destination,webhook,provider_id,'delivered',received_at)
      is distinct from 'ignored'
    or public.record_tagged_workspace_member_email_delivery(outbox_id,next_destination,webhook,provider_id,'delivered',received_at)
      is distinct from 'ignored'
    or public.record_tagged_workspace_member_email_delivery(outbox_id,destination,webhook,provider_id,'delayed',received_at)
      is distinct from 'recorded'
    or public.record_tagged_workspace_member_email_delivery(outbox_id,destination,webhook,provider_id,'delayed',received_at)
      is distinct from 'replayed'
    or public.record_tagged_workspace_member_email_delivery(outbox_id,destination,webhook,provider_id,'delivered',received_at)
      is distinct from 'conflict'
  then raise exception 'A tagged callback escaped its scope or replay contract'; end if;

  if public.workspace_member_email_delivery_review(workspace,outbox_id)->>'deliveryStatus' is not null
  then raise exception 'An early callback alone must not prove delivery'; end if;
  if not public.finish_workspace_member_email(outbox_id,lease_id,'accepted',provider_id)
  then raise exception 'The worker could not record provider acceptance'; end if;
  if public.workspace_member_email_delivery_review(workspace,outbox_id)->>'deliveryStatus' is distinct from 'delayed'
    or public.workspace_member_email_delivery_review(workspace || '-other',outbox_id) is not null
  then raise exception 'Accepted tagged evidence must remain tenant scoped'; end if;

  if public.record_workspace_member_email_delivery_event(webhook || '-legacy',provider_id,'complained',received_at)
      is distinct from 'recorded' then raise exception 'Could not seed legacy evidence'; end if;
  if public.workspace_member_email_delivery_review(workspace,outbox_id)->>'deliveryStatus' is distinct from 'delayed'
    or public.record_tagged_workspace_member_email_delivery(outbox_id,destination,webhook || '-other',gen_random_uuid(),'bounced',received_at)
      is distinct from 'ignored'
  then raise exception 'Unbound evidence changed review'; end if;
  if public.record_workspace_member_email_delivery_event(webhook || '-delivered',provider_id,'delivered',received_at)
      is distinct from 'recorded' then raise exception 'Could not seed the earlier receiver write'; end if;
  if public.record_tagged_workspace_member_email_delivery(outbox_id,destination,webhook || '-delivered',provider_id,'delivered',received_at)
      is distinct from 'replayed' then raise exception 'Scoped evidence could not link the earlier receiver write'; end if;
  if public.workspace_member_email_delivery_review(workspace,outbox_id)->>'deliveryStatus' is distinct from 'delivered'
  then raise exception 'Valid late delivery was lost'; end if;
  reset role;
end $$;
