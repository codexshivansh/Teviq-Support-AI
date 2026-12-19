-- Execute within an isolated staging rollback transaction.
do $$
<<fixture>>
declare
  brand text := 'qa-platform-assistant-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  second_owner text := brand || '-second';
  cofounder_id text := brand || '-cofounder';
  tech_id text := brand || '-technical';
  operations_id text := brand || '-ops';
  support_id text := brand || '-support';
  cofounder_scope uuid := gen_random_uuid();
  tech_scope uuid := gen_random_uuid();
  owner_scope uuid;
  payload jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Assistant QA','fashion','en',true),
    (other_brand,'Other assistant QA','fashion','Hinglish',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (second_owner,'platform_owner','active','fixture','fixture',now()),
    (cofounder_id,'cofounder_admin','active','fixture','fixture',now()),
    (tech_id,'technical_admin','active','fixture','fixture',now()),
    (operations_id,'operations_manager','active','fixture','fixture',now()),
    (support_id,'support_staff','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (cofounder_scope,cofounder_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (tech_scope,tech_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),operations_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),support_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');

  set local role service_role;
  if public.grant_platform_team_workspace_scope(owner_id,owner_id,brand,now()+interval '1 hour','self') is not null
    or public.platform_workspace_assistant_settings(owner_id,brand) is not null
  then raise exception 'Platform Owner received access without an independent grant'; end if;
  owner_scope := public.grant_platform_team_workspace_scope(second_owner,owner_id,brand,now()+interval '1 hour','peer');
  if owner_scope is null then raise exception 'Another verified owner could not grant legitimate workspace access'; end if;
  -- The access checks in this DO block share one statement timestamp.
  reset role;
  update public.platform_team_workspace_scopes set granted_at=now() where id=owner_scope;
  set local role service_role;
  if public.list_platform_workspace_read_restrictions(second_owner,owner_scope)
    is distinct from '{"restricted":[],"eligible":[]}'::jsonb
  then raise exception 'A peer owner grant presented an editable role permission'; end if;

  payload := public.platform_workspace_assistant_settings(cofounder_id,brand);
  if payload is distinct from jsonb_build_object('status','ok','brandId',brand,
      'replyTone','default','salesLanguage','English','version',0)
    or public.platform_workspace_assistant_settings(tech_id,brand) is distinct from payload
    or public.platform_workspace_assistant_settings(operations_id,brand) is not null
    or public.platform_workspace_assistant_settings(support_id,brand,0,'formal',null) is not null
    or public.platform_workspace_assistant_settings(tech_id,other_brand,0,'formal',null) is not null
  then raise exception 'Assistant settings did not enforce an exact workspace and eligible role'; end if;

  if public.platform_workspace_assistant_settings(tech_id,brand,0,'arbitrary prompt',null)->>'status' is distinct from 'invalid'
    or public.platform_workspace_assistant_settings(tech_id,brand,null,'formal',null)->>'status' is distinct from 'invalid'
    or public.platform_workspace_assistant_settings(tech_id,brand,0,'formal',null)
      is distinct from jsonb_build_object('status','ok','brandId',brand,
        'replyTone','formal','salesLanguage','English','version',1)
    or public.platform_workspace_assistant_settings(cofounder_id,brand,0,null,'Hindi')->>'status' is distinct from 'conflict'
    or public.platform_workspace_assistant_settings(cofounder_id,brand,1,'formal',null)->>'version' is distinct from '1'
  then raise exception 'Assistant setting validation, lost-update prevention or no-op replay failed'; end if;
  reset role;
  if (select support_language from public.brands where id=brand) <> 'en'
  then raise exception 'Updating tone rewrote an existing language alias'; end if;

  set local role service_role;
  payload := public.platform_workspace_assistant_settings(cofounder_id,brand,1,null,'Hindi');
  if payload is distinct from jsonb_build_object('status','ok','brandId',brand,
      'replyTone','formal','salesLanguage','Hindi','version',2)
    or not public.set_platform_workspace_read_restriction(owner_id,tech_scope,'assistant_settings',true)
    or public.platform_workspace_assistant_settings(tech_id,brand) is not null
    or public.platform_workspace_assistant_settings(tech_id,brand,2,'friendly',null) is not null
    or public.read_platform_workspace_setup_status(tech_id,brand) is null
    or not public.set_platform_workspace_read_restriction(owner_id,tech_scope,'assistant_settings',false)
    or public.platform_workspace_assistant_settings(tech_id,brand) is distinct from payload
  then raise exception 'Restriction, restore or update did not preserve independent Platform authority'; end if;

  payload := public.list_platform_team_audit(owner_id,null,null);
  if not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.assistant_settings.updated','actorId',tech_id,'actorRole','technical_admin',
      'brandId',brand,'scopeId',tech_scope,'changes',jsonb_build_object(
        'before',jsonb_build_object('replyTone','default','salesLanguage','English'),
        'after',jsonb_build_object('replyTone','formal','salesLanguage','English')
      )
    ))) then raise exception 'Assistant settings audit lost before/after values or grant attribution'; end if;

  if not public.revoke_platform_team_workspace_scope(owner_id,cofounder_scope)
    or public.platform_workspace_assistant_settings(cofounder_id,brand,2,null,'Hinglish') is not null
    or public.platform_workspace_assistant_settings(cofounder_id,brand) is not null
    or public.platform_workspace_assistant_settings(owner_id,brand)->>'salesLanguage' is distinct from 'Hindi'
  then raise exception 'Revocation did not immediately prevent settings reads and writes'; end if;
  reset role;

  if (select count(*) from public.platform_team_workspace_access_audit
    where brand_id=brand and action='workspace.assistant_settings.updated') <> 2
    or (select support_language from public.brands where id=other_brand) <> 'Hinglish'
  then raise exception 'Denied updates or no-op replay changed another workspace or left an audit write'; end if;

  update public.brands set support_language='English' where id=brand;
  set local role service_role;
  if public.platform_workspace_assistant_settings(tech_id,brand,2,'friendly',null)->>'status' is distinct from 'conflict'
    or public.platform_workspace_assistant_settings(tech_id,brand)->>'version' is distinct from '3'
  then raise exception 'A direct authorized language edit failed to advance the workspace settings version'; end if;
  reset role;
  if has_function_privilege('authenticated','public.platform_workspace_assistant_settings(text,text,integer,text,text)','execute')
    or has_function_privilege('anon','public.platform_workspace_assistant_settings(text,text,integer,text,text)','execute')
  then raise exception 'Assistant settings function available directly to clients'; end if;
end $$;
