-- Execute within an isolated staging rollback transaction.
do $$
declare
  brand text := 'qa-customer-assistant-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  admin_id text := brand || '-admin';
  platform_id text := brand || '-platform';
  operator_id text := brand || '-operator';
  subscription_id uuid := gen_random_uuid();
  events jsonb;
  updated jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Customer assistant QA','fashion','en',true),
    (other_brand,'Foreign assistant QA','fashion','English',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
  values (owner_id,brand,owner_id),(other_brand||'-owner',other_brand,other_brand||'-owner');
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,admin_id,'admin','active'),(brand,operator_id,'manager','active'),
    (other_brand,owner_id,'viewer','active');

  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (platform_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (platform_id,brand,platform_id,'fixture',now(),now()+interval '1 hour');

  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,access_started_at)
  values (subscription_id,brand,owner_id,'starter-test-v1','test-plan',99900,'INR','["widget"]',
    30,30000,'fixture',date_trunc('second',now()));

  set local role service_role;
  if public.customer_workspace_assistant_settings(owner_id,brand) is distinct from
      jsonb_build_object('status','ok','brandId',brand,'replyTone','default','salesLanguage','English','version',0)
    or public.customer_workspace_assistant_settings(admin_id,brand) is not null
    or public.customer_workspace_assistant_settings(operator_id,brand,0,'formal',null) is not null
    or public.customer_workspace_assistant_settings(platform_id,brand) is not null
    or public.platform_workspace_assistant_settings(owner_id,brand) is not null
    or public.customer_workspace_assistant_settings(owner_id,other_brand) is not null
    or public.list_customer_assistant_settings_audit(owner_id,other_brand) is not null
  then raise exception 'Customer assistant settings bypassed role, workspace, billing or access domain'; end if;

  updated := public.customer_workspace_assistant_settings(owner_id,brand,0,'formal',null);
  if updated is distinct from
      jsonb_build_object('status','ok','brandId',brand,'replyTone','formal','salesLanguage','English','version',1)
    or public.customer_workspace_assistant_settings(owner_id,brand,1,'formal',null) is distinct from updated
    or public.customer_workspace_assistant_settings(owner_id,brand,1,'user prompt',null)->>'status' is distinct from 'invalid'
    or public.customer_workspace_assistant_settings(owner_id,brand,null,'friendly',null)->>'status' is distinct from 'invalid'
  then raise exception 'Customer assistant settings validation or no-op replay failed'; end if;
  reset role;
  if (select support_language from public.brands where id=brand) <> 'en'
    then raise exception 'Unchanged legacy language was rewritten'; end if;

  set local role service_role;
  updated := public.platform_workspace_assistant_settings(platform_id,brand,1,'friendly','Hindi');
  if updated is distinct from
      jsonb_build_object('status','ok','brandId',brand,'replyTone','friendly','salesLanguage','Hindi','version',2)
    or public.customer_workspace_assistant_settings(owner_id,brand,1,'default',null)->>'status' is distinct from 'conflict'
  then raise exception 'Platform edits failed to share the customer settings version'; end if;
  reset role;

  insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
  select gen_random_uuid(),brand_id,id,access_started_at,
    least(trial_ends_at,access_started_at+interval '72 hours'),'trial',100000
  from public.billing_subscriptions where id=subscription_id;

  set local role service_role;
  updated := public.customer_workspace_assistant_settings(admin_id,brand,2,null,'Hinglish');
  if updated is distinct from
      jsonb_build_object('status','ok','brandId',brand,'replyTone','friendly','salesLanguage','Hinglish','version',3)
    or public.platform_workspace_assistant_settings(platform_id,brand,2,'formal',null)->>'status' is distinct from 'conflict'
    or public.list_customer_assistant_settings_audit(admin_id,brand) is not null
    or public.list_customer_assistant_settings_audit(platform_id,brand) is not null
    or public.customer_workspace_assistant_settings(operator_id,brand) is not null
  then raise exception 'Authorized trial Admin update, restricted history or stale Platform save misbehaved'; end if;

  events := public.list_customer_assistant_settings_audit(owner_id,brand);
  if jsonb_array_length(events) <> 3 or not (events @> jsonb_build_array(
    jsonb_build_object('source','customer','actorRole','admin','actorId',admin_id,'changes',
      jsonb_build_object('before',jsonb_build_object('replyTone','friendly','salesLanguage','Hindi'),
        'after',jsonb_build_object('replyTone','friendly','salesLanguage','Hinglish'))),
    jsonb_build_object('source','platform','actorId',null,'actorRole',null,'changes',
      jsonb_build_object('before',jsonb_build_object('replyTone','formal','salesLanguage','English'),
        'after',jsonb_build_object('replyTone','friendly','salesLanguage','Hindi')))
  )) or position(platform_id in events::text) > 0
  then raise exception 'Owner history failed to attribute edits to their domain or leaked a Platform identity'; end if;
  reset role;

  update public.billing_subscriptions set review_required=true where id=subscription_id;
  set local role service_role;
  if public.customer_workspace_assistant_settings(admin_id,brand,3,'formal',null) is not null
    or public.customer_workspace_assistant_settings(owner_id,brand) is distinct from updated
  then raise exception 'Billing review failed to gate staff while preserving verified owner access'; end if;
  reset role;

  update public.billing_subscriptions set review_required=false where id=subscription_id;
  set local role service_role;
  if not public.change_workspace_team_member_status(brand,owner_id,admin_id,'suspended')
    or public.customer_workspace_assistant_settings(admin_id,brand) is not null
    or public.customer_workspace_assistant_settings(admin_id,brand,3,'formal',null) is not null
  then raise exception 'Suspension failed to revoke assistant reads and writes'; end if;
  reset role;

  if (select count(*) from public.customer_assistant_settings_audit where brand_id=brand) <> 2
    or (select support_language from public.brands where id=other_brand) <> 'English'
    or has_function_privilege('service_role','public.apply_workspace_assistant_settings(public.brands,integer,text,text)','execute')
    or has_function_privilege('authenticated','public.customer_workspace_assistant_settings(text,text,integer,text,text)','execute')
    or has_function_privilege('anon','public.list_customer_assistant_settings_audit(text,text)','execute')
  then raise exception 'An unauthorized or stale edit changed state, or internal data is reachable directly'; end if;
end $$;
