\set ON_ERROR_STOP on
begin;
insert into public.brands (id,brand_name,brand_category,support_language,is_active)
values ('team-analytics-qa','Team analytics QA','fashion','English',true),
       ('team-analytics-other','Team analytics other','fashion','English',true);
insert into public.client_workspace_owners (owner_user_id,brand_id,provisioned_by_user_id)
values ('team-analytics-owner','team-analytics-qa','team-analytics-owner');
insert into public.billing_subscriptions
  (id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,currency,features,
   max_calls_per_day,max_tokens_per_day,consent_version,paid_until,trial_started_at,trial_ends_at,access_started_at)
values ('36f0c981-1461-4b4e-8c24-be2ca780fb1f','team-analytics-qa','team-analytics-owner',
  'growth-test-v1','fixture-plan',319900,'INR','["widget","whatsapp","instagram"]',30,30000,'fixture',
  now()+interval '1 day',now()-interval '43 days',now()-interval '40 days',now()-interval '43 days');
insert into public.ai_usage_cycles (id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
values ('36f0c981-1461-4b4e-8c24-be2ca780fb20','team-analytics-qa','36f0c981-1461-4b4e-8c24-be2ca780fb1f',now()-interval '1 day',now()+interval '1 day','paid',6000000);
insert into public.workspace_team_members (brand_id,user_id,role,status)
values ('team-analytics-qa','team-manager','manager','active'),
       ('team-analytics-qa','team-agent','agent','active');
insert into public.chat_logs (brand_id,customer_id,source,actor_user_id,channel,reply,created_at)
values ('team-analytics-qa','private-customer-id','human_agent','team-agent','whatsapp','private reply',now()-interval '1 hour'),
       ('team-analytics-qa','private-customer-id','human_agent','team-agent','instagram','older private reply',now()-interval '31 days'),
       ('team-analytics-qa','private-customer-id','human_agent',null,'widget','historical unattributed reply',now()-interval '1 hour'),
       ('team-analytics-other','private-customer-id','human_agent','team-agent','widget','other private reply',now()-interval '1 hour');
insert into public.conversation_handoff_actions (brand_id,channel,customer_id,actor_id,paused,action_kind,created_at)
values ('team-analytics-qa','widget','private-customer-id','team-agent',true,'handoff',now()-interval '1 hour'),
       ('team-analytics-qa','instagram','private-customer-id','team-manager',false,'assignment',now()-interval '1 hour');
insert into public.ai_trial_limits (brand_id, enabled, access_mode, max_calls_per_day, max_tokens_per_day)
values ('team-analytics-qa', true, 'paid', 4, 1000);
insert into public.ai_usage_events (id, brand_id, usage_day, channel, model, status, reserved_tokens, total_tokens, created_at)
select gen_random_uuid(), fixture.brand_id, (now() at time zone 'Asia/Kolkata')::date + fixture.day_offset,
  fixture.channel, 'fixture', fixture.status, fixture.reserved, fixture.settled, now() + fixture.time_offset
from (values
  ('team-analytics-qa', 0, 'widget', 'completed', 500, 120, interval '0 seconds'),
  ('team-analytics-qa', 0, 'whatsapp', 'reserved', 200, null, interval '0 seconds'),
  ('team-analytics-qa', 0, 'instagram', 'unknown', 30, null, interval '0 seconds'),
  ('team-analytics-qa', -1, 'widget', 'completed', 500, 500, interval '-1 day'),
  ('team-analytics-qa', 0, 'widget', 'reserved', 900, null, interval '1 hour'),
  ('team-analytics-other', 0, 'widget', 'reserved', 900, null, interval '0 seconds')
) fixture(brand_id, day_offset, channel, status, reserved, settled, time_offset);
set local role service_role;
do $$
declare
  report jsonb := public.read_workspace_team_activity_analytics('team-analytics-qa','team-analytics-owner',null);
  agent jsonb := report->'contributors'->0;
  manager jsonb := report->'contributors'->1;
  usage jsonb := public.read_workspace_team_ai_usage('team-analytics-qa','team-manager');
begin
  if usage is null or usage->'calls' is distinct from '3'::jsonb
     or usage->'tokens' is distinct from '350'::jsonb
     or usage->'remainingCalls' is distinct from '1'::jsonb
     or usage->'remainingTokens' is distinct from '650'::jsonb
     or usage ? 'estimatedUsd' or usage->'trial' ? 'starts_at'
     or public.read_workspace_team_ai_usage('team-analytics-qa','team-agent') is not null
     or public.read_workspace_team_ai_usage('team-analytics-other','team-manager') is not null then
    raise exception 'Shared usage accounting, isolation or redaction failed';
  end if;
  if not public.workspace_team_activity_analytics_allowed('team-analytics-qa','team-analytics-owner')
     or not public.workspace_team_activity_analytics_allowed('team-analytics-qa','team-manager')
     or public.workspace_team_activity_analytics_allowed('team-analytics-qa','team-agent')
     or public.workspace_team_activity_analytics_allowed('team-analytics-other','team-analytics-owner')
     or report is null or jsonb_array_length(report->'contributors') <> 2
     or agent is distinct from '{"actorId":"team-agent","replies":1,"assignments":0,"handoffs":1}'::jsonb
     or manager is distinct from '{"actorId":"team-manager","replies":0,"assignments":1,"handoffs":0}'::jsonb
     or report::text like '%private%' then raise exception 'Incorrect or unsafe analytics'; end if;
  if jsonb_array_length(public.read_workspace_team_activity_analytics('team-analytics-qa','team-analytics-owner','team-agent')->'contributors') <> 1
     or public.read_workspace_team_activity_analytics('team-analytics-other','team-analytics-owner',null) is not null
     or public.read_workspace_team_activity_analytics('team-analytics-qa','unknown',null) is not null
     or public.read_workspace_team_activity_analytics('team-analytics-qa','team-agent',null) is not null
     or public.read_workspace_team_activity_analytics('team-analytics-qa','team-manager',null) is null then
    raise exception 'Pagination or workspace isolation failed';
  end if;
end;
$$;
reset role;
update public.billing_subscriptions set plan_version = 'standard-test-v1' where brand_id = 'team-analytics-qa';
set local role service_role;
do $$
begin
  if public.read_workspace_team_ai_usage('team-analytics-qa','team-manager')->'tokens' is distinct from '350'::jsonb
     or public.workspace_team_activity_analytics_allowed('team-analytics-qa','team-analytics-owner')
     or public.workspace_team_activity_analytics_allowed('team-analytics-qa','team-manager')
     or public.read_workspace_team_activity_analytics('team-analytics-qa','team-analytics-owner',null) is not null then
    raise exception 'Advanced analytics allowed after downgrade';
  end if;
end;
$$;
reset role;
do $$
begin
  if has_function_privilege('authenticated','public.read_workspace_team_activity_analytics(text,text,text)','execute')
     or has_function_privilege('authenticated','public.workspace_team_activity_analytics_allowed(text,text)','execute')
     or has_function_privilege('anon','public.workspace_team_activity_analytics_allowed(text,text)','execute')
     or has_function_privilege('authenticated','public.read_workspace_team_ai_usage(text,text)','execute')
     or has_function_privilege('anon','public.read_workspace_team_ai_usage(text,text)','execute') then
    raise exception 'Direct client analytics access allowed';
  end if;
end;
$$;
rollback;
