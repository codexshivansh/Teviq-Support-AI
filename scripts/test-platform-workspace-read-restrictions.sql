-- Execute within an isolated staging rollback transaction.
do $$
<<fixture>>
declare
  brand text := 'qa-platform-restrictions-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  member_id text := brand || '-ops';
  technical_id text := brand || '-tech';
  technical_scope uuid := gen_random_uuid();
  technical_replacement uuid := gen_random_uuid();
  technical_other_scope uuid := gen_random_uuid();
  scope_id uuid := gen_random_uuid();
  other_scope uuid := gen_random_uuid();
  payload jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Restricted QA','fashion','English',true),
    (other_brand,'Unrestricted QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (member_id,'operations_manager','active','fixture','fixture',now()),
    (technical_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (scope_id,member_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (other_scope,member_id,other_brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (technical_scope,technical_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (technical_other_scope,technical_id,other_brand,owner_id,'fixture',now(),now()+interval '1 hour');

  set local role service_role;
  if public.set_platform_workspace_read_restriction(member_id,scope_id,'onboarding',true)
    or public.set_platform_workspace_read_restriction(owner_id,scope_id,'inbox_review',true)
    or public.list_platform_workspace_read_restrictions(member_id,scope_id) is not null
  then raise exception 'Non-owner or out-of-role permission change accepted'; end if;

  if not public.set_platform_workspace_read_restriction(owner_id,scope_id,'onboarding',true)
    or not public.set_platform_workspace_read_restriction(owner_id,scope_id,'onboarding',true)
  then raise exception 'Restriction or idempotent replay failed'; end if;
  payload := public.read_platform_workspace_setup_status(member_id,brand);
  if payload is null or payload ? 'onboarding' or not (payload ? 'subscriptionSupport')
    or not (public.read_platform_workspace_setup_status(member_id,other_brand) ? 'onboarding')
    or public.list_platform_workspace_read_restrictions(owner_id,scope_id) is distinct from
      '{"restricted":["onboarding"],"eligible":["onboarding","subscription_support","support_activity"]}'::jsonb
  then raise exception 'Restriction affected the wrong workspace or field'; end if;

  if not public.set_platform_workspace_read_restriction(owner_id,scope_id,'onboarding',false)
    or not public.set_platform_workspace_read_restriction(owner_id,scope_id,'onboarding',false)
  then raise exception 'Restoring role defaults failed'; end if;
  if not (public.read_platform_workspace_setup_status(member_id,brand) ? 'onboarding')
    or public.read_platform_workspace_setup_status(member_id,brand) ? 'inboxReview'
  then raise exception 'Restoring default either failed or expanded role privileges'; end if;
  reset role;

  if (select count(*) from public.platform_team_workspace_access_audit audit
    where audit.scope_id=fixture.scope_id and audit.action in ('workspace.permission.restricted','workspace.permission.restored')
      and audit.actor_user_id=owner_id and audit.permission='onboarding') <> 2
  then raise exception 'Permission audit was missing or duplicated'; end if;
  if has_table_privilege('authenticated','public.platform_workspace_read_restrictions','select')
    or has_function_privilege('anon','public.set_platform_workspace_read_restriction(text,uuid,text,boolean)','execute')
  then raise exception 'Permission store available to clients'; end if;

  set local role service_role;
  if public.list_platform_workspace_read_restrictions(owner_id,technical_scope) is distinct from
      '{"restricted":[],"eligible":["inbox_review","assistant_settings"]}'::jsonb
    or not (public.read_platform_workspace_setup_status(technical_id,brand) ? 'inboxReview')
    or public.set_platform_workspace_read_restriction(owner_id,technical_scope,'subscription_support',true)
  then raise exception 'Technical Admin role defaults or eligibility are incorrect'; end if;

  if not public.set_platform_workspace_read_restriction(owner_id,technical_scope,'inbox_review',true)
  then raise exception 'Technical Admin inbox restriction failed'; end if;
  payload := public.read_platform_workspace_setup_status(technical_id,brand);
  if payload is null or payload ? 'inboxReview'
    or not (public.read_platform_workspace_setup_status(technical_id,other_brand) ? 'inboxReview')
  then raise exception 'Technical Admin restriction crossed workspace boundaries'; end if;
  reset role;

  insert into public.platform_team_workspace_scopes
    (id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (technical_replacement,technical_id,brand,owner_id,'fixture',now(),now()+interval '2 hours');
  update public.platform_team_workspace_scopes set revoked_at=now() where id=technical_scope;
  set local role service_role;
  payload := public.read_platform_workspace_setup_status(technical_id,brand);
  if payload is null or payload ? 'inboxReview'
    or public.list_platform_workspace_read_restrictions(owner_id,technical_replacement) is distinct from
      '{"restricted":["inbox_review"],"eligible":["inbox_review","assistant_settings"]}'::jsonb
    or public.set_platform_workspace_read_restriction(owner_id,technical_scope,'inbox_review',false)
  then raise exception 'Replacement grant bypassed an existing restriction or revived a revoked grant'; end if;

  if not public.set_platform_workspace_read_restriction(owner_id,technical_replacement,'inbox_review',false)
    or not (public.read_platform_workspace_setup_status(technical_id,brand) ? 'inboxReview')
  then raise exception 'Current grant could not restore the Technical Admin role default'; end if;
  reset role;

  set local role service_role;
  payload := public.list_platform_team_audit(owner_id,null,null);
  if not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restricted','actorId',owner_id,'memberId',technical_id,
      'brandId',brand,'scopeId',technical_scope,'permission','inbox_review'
    ))) or not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restored','actorId',owner_id,'memberId',technical_id,
      'brandId',brand,'scopeId',technical_replacement,'permission','inbox_review'
    ))) or public.list_platform_team_audit(technical_id,null,null) is not null
  then raise exception 'Permission audit did not bind the actor, target member and exact grant'; end if;
  reset role;
  if has_function_privilege('authenticated','public.list_platform_team_audit(text,timestamptz,uuid)','execute')
  then raise exception 'Platform audit available directly to authenticated clients'; end if;

  update public.platform_team_members set status='suspended' where user_id=technical_id;
  set local role service_role;
  if public.read_platform_workspace_setup_status(technical_id,brand) is not null
    or public.list_platform_workspace_read_restrictions(owner_id,technical_replacement) is not null
    or public.set_platform_workspace_read_restriction(owner_id,technical_replacement,'inbox_review',true)
  then raise exception 'An active grant retained authority after staff suspension'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where id=fixture.scope_id;
  set local role service_role;
  if public.set_platform_workspace_read_restriction(owner_id,scope_id,'onboarding',true)
    or public.list_platform_workspace_read_restrictions(owner_id,scope_id) is not null
  then raise exception 'Revoked grant could be modified'; end if;
  reset role;
end $$;

do $$
<<activity_fixture>>
declare
  brand text := 'qa-platform-activity-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  cofounder_id text := brand || '-cofounder';
  ops_id text := brand || '-ops';
  tech_id text := brand || '-tech';
  support_id text := brand || '-support';
  ops_scope uuid := gen_random_uuid();
  expected jsonb := '{"conversations":3,"humanReplies":1,"escalatedTurns":2}'::jsonb;
  actor text;
  payload jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Platform activity QA','fashion','English',true),
    (other_brand,'Unassigned activity QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (cofounder_id,'cofounder_admin','active','fixture','fixture',now()),
    (ops_id,'operations_manager','active','fixture','fixture',now()),
    (tech_id,'technical_admin','active','fixture','fixture',now()),
    (support_id,'support_staff','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (gen_random_uuid(),owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),cofounder_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (ops_scope,ops_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),tech_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),support_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  insert into public.chat_logs(brand_id,customer_id,channel,message,source,escalated,created_at)
  values (brand,'one','widget','private QA message','ai',true,now()-interval '1 day'),
    (brand,'one','widget','private QA reply','human_agent',false,now()-interval '1 hour'),
    (brand,'one','whatsapp','private QA message','ai',false,now()-interval '2 days'),
    (brand,'two','instagram','private QA message','ai',true,now()-interval '3 days'),
    (brand,null,'widget','private legacy message','ai',false,now()-interval '1 day'),
    (brand,'old','widget','expired row','human_agent',true,now()-interval '8 days'),
    (brand,'future','widget','future row','human_agent',true,now()+interval '1 day'),
    (other_brand,'other','widget','foreign tenant row','human_agent',true,now()-interval '1 day');

  set local role service_role;
  foreach actor in array array[owner_id,cofounder_id,ops_id] loop
    payload := public.read_platform_workspace_setup_status(actor,brand);
    if payload->'supportActivity' is distinct from expected or position('private' in payload::text) > 0
      or public.read_platform_workspace_setup_status(actor,other_brand) is not null
    then raise exception 'Support activity aggregate, scope or data minimization mismatch'; end if;
  end loop;
  foreach actor in array array[tech_id,support_id] loop
    payload := public.read_platform_workspace_setup_status(actor,brand);
    if payload is null or payload ? 'supportActivity'
    then raise exception 'Support activity role visibility mismatch'; end if;
  end loop;

  if public.set_platform_workspace_read_restriction(ops_id,ops_scope,'support_activity',true)
    or not public.set_platform_workspace_read_restriction(owner_id,ops_scope,'support_activity',true)
  then raise exception 'Support activity restriction authority failed'; end if;
  payload := public.read_platform_workspace_setup_status(ops_id,brand);
  if payload is null or payload ? 'supportActivity' or not (payload ? 'subscriptionSupport')
    or public.read_platform_workspace_setup_status(cofounder_id,brand)->'supportActivity' is distinct from expected
  then raise exception 'Support activity restriction removed unrelated access'; end if;
  if not public.set_platform_workspace_read_restriction(owner_id,ops_scope,'support_activity',false)
    or public.read_platform_workspace_setup_status(ops_id,brand)->'supportActivity' is distinct from expected
  then raise exception 'Support activity restore failed'; end if;

  payload := public.list_platform_team_audit(owner_id,null,null);
  if not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restricted','actorId',owner_id,'memberId',ops_id,
      'brandId',brand,'scopeId',ops_scope,'permission','support_activity'
    ))) or not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restored','actorId',owner_id,'memberId',ops_id,
      'brandId',brand,'scopeId',ops_scope,'permission','support_activity'
    )))
  then raise exception 'Support activity restrictions were not audited to the exact grant'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where id=ops_scope;
  set local role service_role;
  if public.read_platform_workspace_setup_status(ops_id,brand) is not null
    or public.set_platform_workspace_read_restriction(owner_id,ops_scope,'support_activity',false)
  then raise exception 'Revoked scope retained support activity authority'; end if;
  reset role;
  if has_function_privilege('authenticated','public.read_platform_workspace_setup_status(text,text)','execute')
    or has_function_privilege('anon','public.read_platform_workspace_setup_status(text,text)','execute')
  then raise exception 'Support activity RPC exposed directly to clients'; end if;
end $$;
