\set ON_ERROR_STOP on
begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-expiry-activity-qa', 'Expiry activity QA', 'fashion', 'English', true);
insert into public.workspace_team_invitations
  (id, brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at)
values ('43259fac-c128-4005-b0a4-1e98966fee54', 'team-expiry-activity-qa', 'expiry-inviter',
  'expiry-test@example.invalid', 'agent', repeat('af', 32),
  statement_timestamp() - interval '49 hours', statement_timestamp() - interval '1 hour');

set local role service_role;
do $$
declare
  event_key constant text := 'invite-ended:43259fac-c128-4005-b0a4-1e98966fee54';
  event jsonb;
begin
  select item into strict event
  from jsonb_array_elements(public.list_workspace_team_activity('expiry-inviter')) item
  where item->>'id' = event_key;
  if event->>'kind' is distinct from 'invitation_expired'
     or not public.mark_workspace_team_activity_read('expiry-inviter', event_key)
     or public.mark_workspace_team_activity_read('other-inviter', event_key) then
    raise exception 'Expiry event or recipient-specific receipt unavailable';
  end if;
end $$;
reset role;

update public.workspace_team_invitations
set revoked_at = clock_timestamp(), revoked_by = 'expiry-inviter'
where id = '43259fac-c128-4005-b0a4-1e98966fee54';

do $$
declare
  event jsonb;
  expired_at timestamptz;
begin
  select expires_at into strict expired_at from public.workspace_team_invitations
  where id = '43259fac-c128-4005-b0a4-1e98966fee54';
  select item into strict event
  from jsonb_array_elements(public.list_workspace_team_activity('expiry-inviter')) item
  where item->>'id' = 'invite-ended:43259fac-c128-4005-b0a4-1e98966fee54';
  if event->>'kind' is distinct from 'invitation_expired'
     or (event->>'occurredAt')::timestamptz is distinct from expired_at
     or (event->>'read')::boolean is distinct from true then
    raise exception 'Late revocation rewrote the expiry event or its read receipt';
  end if;
end $$;
rollback;
