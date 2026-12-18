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
insert into public.workspace_team_invitations (
  id, brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at, revoked_at, revoked_by
) values
  ('41cd86c5-35e8-488b-a5f6-c0dfb5e62bb3', 'team-activity-test', 'activity-owner',
   'expired@example.invalid', 'agent', repeat('146b',16), now() - interval '49 hours',
   now() - interval '1 hour', null, null),
  ('41cd86c5-35e8-488b-a5f6-c0dfb5e62bb4', 'team-activity-test', 'activity-owner',
   'revoked@example.invalid', 'agent', repeat('146c',16), now() - interval '1 hour',
   now() + interval '47 hours', now(), 'activity-owner');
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
  owner_items jsonb := public.list_workspace_team_activity('activity-owner');
  revoked_key constant text := 'invite-ended:41cd86c5-35e8-488b-a5f6-c0dfb5e62bb4';
  event_key constant text := 'member:41cd86c5-35e8-488b-a5f6-c0dfb5e62bb2';
begin
  items := public.list_workspace_team_activity('activity-recipient');
  if jsonb_array_length(items) <> 2 or not items @> '[{"kind":"seat_limit_changed","read":false}]'
     or jsonb_array_length(owner_items) is distinct from 6
     or not owner_items @> '[{"kind":"invitation_created"},{"kind":"invitee_joined"},{"kind":"invitation_expired"},{"kind":"invitation_revoked"}]'
     or owner_items::text like '%example%'
     or public.mark_workspace_team_activity_read('activity-recipient', revoked_key)
     or not public.mark_workspace_team_activity_read('activity-owner', revoked_key)
     or not public.mark_workspace_team_activity_read('activity-owner', revoked_key)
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
