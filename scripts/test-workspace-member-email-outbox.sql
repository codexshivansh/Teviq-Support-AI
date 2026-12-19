-- Run within an isolated staging rollback transaction.
do $$
<<fixture>>
declare
  brand text := 'qa-member-email-' || gen_random_uuid();
  member text := 'user_fixture';
  event_id uuid := gen_random_uuid();
  old_event uuid := gen_random_uuid();
  lease_id uuid := gen_random_uuid();
  provider uuid := gen_random_uuid();
  payload jsonb;
begin
  if has_table_privilege('authenticated','public.workspace_member_email_outbox','select')
    or has_table_privilege('service_role','public.workspace_member_email_outbox','select')
    or has_function_privilege('anon','public.claim_workspace_member_email(text,text,uuid)','execute')
    or not has_function_privilege('service_role','public.claim_workspace_member_email(text,text,uuid)','execute')
  then raise exception 'Unexpected member email outbox grants'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Member Email Fixture','fashion','English',true);
  insert into public.workspace_team_member_audit
    (id,brand_id,actor_user_id,member_user_id,previous_status,new_status,occurred_at)
  values (event_id,brand,'system:billing_seat_reconciliation',member,'active','suspended',now()),
    (old_event,brand,'fixture',member,'suspended','active',now()-interval '25 hours');

  set local role service_role;
  if public.claim_workspace_member_email(brand,'different-user',lease_id) is not null
    or public.claim_workspace_member_email(brand||'-foreign',member,lease_id) is not null
  then raise exception 'Unscoped queue claim succeeded'; end if;
  payload := public.claim_workspace_member_email(brand,member,lease_id);
  if payload is distinct from jsonb_build_object('id',event_id,'kind','seat_limit_changed',
    'status','suspended','role',null,'permission',null)
  then raise exception 'Unexpected scoped claim or payload'; end if;
  if public.claim_workspace_member_email(brand,member,gen_random_uuid()) is not null
    or public.finish_workspace_member_email(event_id,gen_random_uuid(),'accepted',provider)
    or public.finish_workspace_member_email(event_id,lease_id,'accepted',null)
  then raise exception 'Invalid claim or completion succeeded'; end if;
  if not public.finish_workspace_member_email(event_id,lease_id,'accepted',provider)
  then raise exception 'Valid completion failed'; end if;
  if public.finish_workspace_member_email(event_id,lease_id,'accepted',provider)
    or public.claim_workspace_member_email(brand,member,gen_random_uuid()) is not null
  then raise exception 'Accepted event was replayed'; end if;
  reset role;

  if (select state from public.workspace_member_email_outbox o where o.event_id=fixture.old_event)
      is distinct from 'needs_review'
    or (select count(*) from public.workspace_member_email_outbox o where o.brand_id=fixture.brand) <> 2
  then raise exception 'Queue expiry or audit deduplication failed'; end if;
end $$;
