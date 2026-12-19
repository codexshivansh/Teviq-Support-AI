-- Execute inside a transaction and roll back after checking the function.
do $$
<<fixture>>
declare
  fixture_brand text := 'qa-team-review-' || gen_random_uuid();
  other_brand text := fixture_brand || '-other';
  actor text := fixture_brand || '-manager';
  event_id bigint;
  reason text := 'Synthetic staging review evidence.';
begin
  if has_function_privilege('anon', 'public.resolve_workspace_channel_message(bigint,text,text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.resolve_workspace_channel_message(bigint,text,text,text)', 'execute')
    or not has_function_privilege('service_role', 'public.resolve_workspace_channel_message(bigint,text,text,text)', 'execute')
  then raise exception 'Unexpected review function grants'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (fixture_brand,'QA Team Review','fashion','English',true),
    (other_brand,'QA Other Review','fashion','English',true);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (fixture_brand,actor,'manager','active'), (other_brand,actor,'manager','active');
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status)
  values ('whatsapp',fixture_brand,fixture_brand,fixture_brand,'qa-customer','Synthetic review',now(),'needs_review')
  returning id into event_id;

  set local role service_role;
  if public.resolve_workspace_channel_message(event_id,other_brand,actor,reason) <> 'state_changed'
    or public.resolve_workspace_channel_message(event_id,fixture_brand,'foreign-actor',reason) <> 'denied'
  then raise exception 'Cross-workspace review authorized'; end if;
  reset role;

  update public.workspace_team_members set role='viewer' where brand_id=fixture_brand and user_id=actor;
  set local role service_role;
  if public.resolve_workspace_channel_message(event_id,fixture_brand,actor,reason) <> 'denied'
  then raise exception 'Revoked role could resolve a review'; end if;
  reset role;

  update public.workspace_team_members set role='manager' where brand_id=fixture_brand and user_id=actor;
  set local role service_role;
  if public.resolve_workspace_channel_message(event_id,fixture_brand,actor,reason) <> 'resolved'
  then raise exception 'Manager resolution failed'; end if;
  if public.resolve_workspace_channel_message(event_id,fixture_brand,actor,reason) <> 'state_changed'
  then raise exception 'Resolution replay changed state'; end if;
  reset role;

  if (select count(*) from public.channel_message_reviews r
      where r.event_id=fixture.event_id and r.actor_id=actor and r.action='resolve' and r.reason=fixture.reason) <> 1
  then raise exception 'Expected one attributed review'; end if;
end $$;
