\set ON_ERROR_STOP on
begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-activity-test', 'Activity test', 'fashion', 'English', true);
insert into public.workspace_team_invitations (
  id, brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at,
  accepted_at, accepted_user_id
) values (
  '41cd86c5-35e8-488b-a5f6-c0dfb5e62bb1', 'team-activity-test', 'activity-owner',
  'activity@example.com', 'agent', repeat('146a',16), now() - interval '1 hour',
  now() + interval '47 hours', now(), 'activity-recipient'
);
insert into public.workspace_team_member_audit (
  id, brand_id, actor_user_id, member_user_id, previous_status, new_status, occurred_at
) values (
  '41cd86c5-35e8-488b-a5f6-c0dfb5e62bb2', 'team-activity-test', 'system:billing_seat_reconciliation',
  'activity-recipient', 'active', 'suspended', now()
);

set local role service_role;
do $$
declare
  items jsonb;
  event_key constant text := 'member:41cd86c5-35e8-488b-a5f6-c0dfb5e62bb2';
begin
  items := public.list_workspace_team_activity('activity-recipient');
  if jsonb_array_length(items) <> 2 or not items @> '[{"kind":"seat_limit_changed","read":false}]'
     or public.list_workspace_team_activity('activity-owner') is distinct from '[]'::jsonb
     or public.mark_workspace_team_activity_read('other-user', event_key)
     or not public.mark_workspace_team_activity_read('activity-recipient', event_key)
     or not public.mark_workspace_team_activity_read('activity-recipient', event_key)
     or has_function_privilege('authenticated', 'public.list_workspace_team_activity(text)', 'execute')
     or has_function_privilege('anon', 'public.mark_workspace_team_activity_read(text,text)', 'execute') then
    raise exception 'Activity recipient, read state or direct privilege assertion failed';
  end if;
end $$;
do $$
begin
  if not public.list_workspace_team_activity('activity-recipient') @> '[{"kind":"seat_limit_changed","read":true}]'
     or not public.list_workspace_team_activity('activity-recipient') @> '[{"kind":"invitation_accepted","read":false}]' then
    raise exception 'Read state did not survive subsequent lookup';
  end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.workspace_team_activity_reads where recipient_user_id = 'activity-recipient') <> 1 then
    raise exception 'Read receipt must be idempotent';
  end if;
end $$;
rollback;
