\set ON_ERROR_STOP on
begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('activity-page-fixture', 'Activity page', 'fashion', 'English', true);
insert into public.workspace_team_member_audit
  (brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at)
select 'activity-page-fixture', 'actor', 'page-recipient', 'active', 'suspended',
  now() - interval '1 hour' from generate_series(1, 51);
insert into public.workspace_team_member_audit
  (id, brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at)
values ('10304173-9271-47e5-8404-eb2cabde9b91', 'activity-page-fixture', 'actor',
  'page-outsider', 'active', 'suspended', now());
set local role service_role;
do $$
declare
  first_page jsonb := public.page_workspace_team_activity('page-recipient', null);
  next_event text := first_page->>'next';
  second_page jsonb := public.page_workspace_team_activity('page-recipient', next_event);
  older_id text := second_page->'activity'->0->>'id';
begin
  if jsonb_array_length(first_page->'activity') <> 50
     or next_event is distinct from first_page->'activity'->49->>'id'
     or jsonb_array_length(second_page->'activity') <> 1
     or second_page->>'next' is not null
     or older_id <= next_event
     or first_page->'activity' @> jsonb_build_array(jsonb_build_object('id', older_id)) then
    raise exception 'Activity pagination skipped or repeated events with the same timestamp';
  end if;
  if public.page_workspace_team_activity('page-outsider', next_event) is not null
     or public.page_workspace_team_activity('page-recipient', 'member:10304173-9271-47e5-8404-eb2cabde9b91') is not null
     or has_function_privilege('authenticated', 'public.page_workspace_team_activity(text,text)', 'execute') then
    raise exception 'Activity pagination accepted another recipient cursor or direct client access';
  end if;
  if not public.mark_workspace_team_activity_read('page-recipient', older_id)
     or public.mark_workspace_team_activity_read('page-outsider', older_id) then
    raise exception 'An older event could not be marked read by its exact recipient';
  end if;
  if not (public.page_workspace_team_activity('page-recipient', next_event)->'activity' @> '[{"read":true}]') then
    raise exception 'An older event did not retain read state';
  end if;
end;
$$;
rollback;
