do $$
declare
  primary_brand text := 'qa-handoff-read-' || gen_random_uuid();
  other_brand text := primary_brand || '-foreign';
  manager text := primary_brand || '-manager';
  agent text := primary_brand || '-agent';
  handoff_reader text := 'public.get_workspace_team_conversation_handoff(text,text,text,text)';
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (primary_brand,'Handoff read QA','fashion','English',true),
      (other_brand,'Other Handoff read QA','fashion','English',true);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
    values (primary_brand,manager,'manager','active'),(primary_brand,agent,'agent','active');
  insert into public.chat_logs(brand_id,channel,customer_id,message)
    values (primary_brand,'widget','customer','QA transcript'),(primary_brand,'widget','new','QA new transcript'),
      (other_brand,'widget','customer','Foreign QA transcript');
  insert into public.conversation_handoffs(brand_id,channel,customer_id,paused,owner_id,assigned_user_id)
    values (primary_brand,'widget','customer',true,manager,agent),
      (primary_brand,'widget','removed-transcript',true,manager,null),
      (other_brand,'widget','customer',true,other_brand || '-owner',null);

  if has_function_privilege('authenticated',handoff_reader,'execute')
    or has_function_privilege('anon',handoff_reader,'execute')
    or not has_function_privilege('service_role',handoff_reader,'execute')
  then raise exception 'Incorrect scoped handoff read grants'; end if;

  set local role service_role;
  if public.get_workspace_team_conversation_handoff(primary_brand,'widget','customer',manager)
        ->>'owner_id' is distinct from manager
    or public.get_workspace_team_conversation_handoff(primary_brand,'widget','new',manager)
        is distinct from '{"paused":false,"owner_id":null}'::jsonb
    or public.get_workspace_team_conversation_handoff(other_brand,'widget','customer',manager) is not null
    or public.get_workspace_team_conversation_handoff(primary_brand,'widget','removed-transcript',manager) is not null
    or public.get_workspace_team_conversation_handoff(primary_brand,'whatsapp','customer',manager) is not null
    or public.get_workspace_team_conversation_handoff(primary_brand,'widget','customer',agent) is not null
  then raise exception 'Handoff read must match current role, workspace, channel and transcript'; end if;
  reset role;

  update public.workspace_team_members set status='suspended'
    where brand_id=primary_brand and user_id=manager;

  set local role service_role;
  if public.get_workspace_team_conversation_handoff(primary_brand,'widget','customer',manager) is not null
  then raise exception 'Handoff data remained visible after suspension'; end if;
  reset role;
end $$;
