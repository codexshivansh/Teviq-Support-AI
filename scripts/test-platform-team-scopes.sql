\set ON_ERROR_STOP on
begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('scope-active', 'Assigned workspace', 'fashion', 'English', true),
       ('scope-hidden', 'Unassigned workspace', 'fashion', 'English', true),
       ('scope-expired', 'Expired assignment', 'fashion', 'English', true),
       ('scope-revoked', 'Revoked assignment', 'fashion', 'English', true);
insert into public.platform_team_members (
  user_id, role, status, verified_by, verification_reference, verified_at
) values
  ('platform-support-fixture', 'support_staff', 'active', 'fixture', 'fixture', now()),
  ('platform-owner-fixture', 'platform_owner', 'active', 'fixture', 'fixture', now()),
  ('platform-suspended-fixture', 'support_staff', 'suspended', 'fixture', 'fixture', now());
insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('customer-owner-fixture', 'scope-active', 'customer-owner-fixture');
insert into public.platform_team_workspace_scopes (
  user_id, brand_id, granted_by, evidence_reference, granted_at, expires_at, revoked_at
) values
  ('platform-support-fixture', 'scope-active', 'platform-owner-fixture', 'fixture', now(), now() + interval '1 day', null),
  ('platform-support-fixture', 'scope-active', 'platform-owner-fixture', 'fixture', now(), now() + interval '2 days', null),
  ('platform-support-fixture', 'scope-expired', 'platform-owner-fixture', 'fixture', now() - interval '2 days', now() - interval '1 day', null),
  ('platform-support-fixture', 'scope-revoked', 'platform-owner-fixture', 'fixture', now(), now() + interval '1 day', now()),
  ('platform-suspended-fixture', 'scope-hidden', 'platform-owner-fixture', 'fixture', now(), now() + interval '1 day', null);

set local role service_role;
do $$
declare
  result jsonb;
begin
  result := public.list_platform_team_workspace_scopes('platform-support-fixture', null);
  if jsonb_array_length(result) is distinct from 1 or result->0->>'brandId' is distinct from 'scope-active'
     or (result->0) ? 'evidence_reference'
     or public.list_platform_team_workspace_scopes('platform-owner-fixture', null) is distinct from '[]'::jsonb
     or public.list_platform_team_workspace_scopes('platform-suspended-fixture', null) is not null
     or public.list_platform_team_workspace_scopes('customer-owner-fixture', null) is not null
     or public.workspace_team_role('platform-support-fixture', 'scope-active') is not null
     or has_function_privilege('authenticated', 'public.list_platform_team_workspace_scopes(text,text)', 'execute')
     or has_function_privilege('anon', 'public.list_platform_team_workspace_scopes(text,text)', 'execute') then
    raise exception 'Unexpected platform workspace scope';
  end if;
end $$;
do $$
declare
  grants jsonb := public.list_platform_workspace_grants('platform-owner-fixture', null);
begin
  if jsonb_array_length(grants) is distinct from 3
     or exists (select 1 from jsonb_array_elements(grants) as item
       where item->>'brandId' in ('scope-revoked', 'scope-expired') or item ? 'evidenceReference')
     or public.list_platform_workspace_grants('platform-support-fixture', null) is not null
     or has_function_privilege('authenticated', 'public.list_platform_workspace_grants(text,uuid)', 'execute')
     or jsonb_array_length(public.list_platform_workspace_grants(
         'platform-owner-fixture', (grants->0->>'scopeId')::uuid)) is distinct from 2 then
    raise exception 'Unexpected platform grant directory';
  end if;
end $$;
reset role;

do $$
begin
  if (select count(*) from public.platform_team_workspace_access_audit
      where actor_user_id = 'platform-support-fixture' and brand_id = 'scope-active'
        and actor_role = 'support_staff' and action = 'workspace.directory.read') <> 1 then
    raise exception 'Expected one audit record for each returned workspace';
  end if;
end $$;
set local role service_role;
do $$
declare
  scope_id uuid;
  expiry timestamptz := now() + interval '1 day';
begin
  if public.grant_platform_team_workspace_scope(
       'platform-support-fixture', 'platform-owner-fixture', 'scope-hidden', expiry, 'ticket-1'
     ) is not null
     or public.grant_platform_team_workspace_scope(
       'platform-owner-fixture', 'platform-owner-fixture', 'scope-hidden', expiry, 'ticket-1'
     ) is not null then
    raise exception 'Improper grant accepted';
  end if;
  scope_id := public.grant_platform_team_workspace_scope(
    'platform-owner-fixture', 'platform-support-fixture', 'scope-hidden', expiry, 'ticket-2'
  );
  if scope_id is null or public.grant_platform_team_workspace_scope(
    'platform-owner-fixture', 'platform-support-fixture', 'scope-hidden', expiry, 'ticket-2'
  ) is distinct from scope_id then
    raise exception 'Expected idempotent scope grant';
  end if;
end $$;

do $$
declare
  scope_id uuid;
begin
  scope_id := public.grant_platform_team_workspace_scope(
    'platform-owner-fixture', 'platform-support-fixture', 'scope-hidden', now() + interval '1 day', 'ticket-2'
  );
  if public.list_platform_team_workspace_scopes('platform-support-fixture', 'scope-active')->0->>'brandId'
     is distinct from 'scope-hidden' then
    raise exception 'Granted scope not visible';
  end if;
  if public.revoke_platform_team_workspace_scope('platform-support-fixture', scope_id)
     or not public.revoke_platform_team_workspace_scope('platform-owner-fixture', scope_id)
     or not public.revoke_platform_team_workspace_scope('platform-owner-fixture', scope_id) then
    raise exception 'Unexpected scope revocation result';
  end if;
  if public.list_platform_team_workspace_scopes('platform-support-fixture', 'scope-active') is distinct from '[]'::jsonb then
    raise exception 'Revoked scope still visible';
  end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.platform_team_workspace_access_audit
      where actor_user_id = 'platform-owner-fixture' and brand_id = 'scope-hidden'
        and action in ('workspace.scope.granted', 'workspace.scope.revoked')) <> 2 then
    raise exception 'Expected one grant and one revoke audit event';
  end if;
end $$;

insert into public.platform_team_members (
  user_id, role, status, verified_by, verification_reference, verified_at
) values ('second-platform-owner-fixture', 'platform_owner', 'active', 'fixture', 'fixture', now());

set local role service_role;
do $$
begin
  if public.update_platform_team_member('platform-support-fixture', 'platform-owner-fixture', null, 'suspended')
     or public.update_platform_team_member('platform-owner-fixture', 'second-platform-owner-fixture', null, 'removed')
     or public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', 'platform_owner', null)
     or not public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', 'technical_admin', 'suspended')
     or not public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', 'technical_admin', 'suspended')
     or public.list_platform_team_members('platform-support-fixture', null) is not null then
    raise exception 'Platform member authority or last-owner protection failed';
  end if;
end $$;
do $$
begin
  if public.platform_team_role('platform-support-fixture') is not null
     or not public.list_platform_team_members('platform-owner-fixture', null)
       @> '[{"userId":"platform-support-fixture","role":"technical_admin","status":"suspended"}]'::jsonb
     or not public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', null, 'active') then
    raise exception 'Suspension or reactivation failed';
  end if;
end $$;
do $$
begin
  if public.platform_team_role('platform-support-fixture') is distinct from 'technical_admin'
     or not public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', null, 'removed')
     or public.update_platform_team_member('platform-owner-fixture', 'platform-support-fixture', null, 'active') then
    raise exception 'Removal or restoration safeguard failed';
  end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.platform_team_member_audit where member_user_id = 'platform-support-fixture') <> 3
     or exists (select from public.platform_team_workspace_scopes
        where user_id = 'platform-support-fixture' and revoked_at is null) then
    raise exception 'Expected atomic platform audit and scope revocation';
  end if;
end $$;
insert into public.platform_team_members (
  user_id, role, status, verified_by, verification_reference, verified_at
) values
  ('transfer-recipient', 'technical_admin', 'active', 'fixture', 'fixture', now()),
  ('transfer-outsider', 'support_staff', 'active', 'fixture', 'fixture', now());

do $$
begin
  perform set_config('teviq.test_owner_count_before_transfer',
    (select count(*)::text from public.platform_team_members where role = 'platform_owner' and status = 'active'), true);
end $$;

set local role service_role;
do $$
declare
  transfer_id uuid;
begin
  if public.request_platform_team_owner_transfer('transfer-recipient', 'transfer-outsider') is not null then
    raise exception 'Non-owner could initiate an ownership transfer';
  end if;
  transfer_id := public.request_platform_team_owner_transfer('platform-owner-fixture', 'transfer-recipient');
  if public.list_platform_team_owner_transfers('platform-owner-fixture')->0->>'direction'
       is distinct from 'outgoing'
     or public.list_platform_team_owner_transfers('transfer-recipient')->0->>'counterpartyUserId'
       is distinct from 'platform-owner-fixture'
     or public.list_platform_team_owner_transfers('transfer-outsider') is distinct from '[]'::jsonb
     or public.list_platform_team_owner_transfers('customer-owner-fixture') is not null then
    raise exception 'Transfer listing leaked beyond the exact participants';
  end if;
  if transfer_id is null or public.accept_platform_team_owner_transfer('transfer-outsider', transfer_id)
     or not public.cancel_platform_team_owner_transfer('transfer-recipient', transfer_id)
     or public.accept_platform_team_owner_transfer('transfer-recipient', transfer_id) then
    raise exception 'Transfer recipient or cancellation protections failed';
  end if;
  transfer_id := public.request_platform_team_owner_transfer('platform-owner-fixture', 'transfer-recipient');
  if transfer_id is null or not public.accept_platform_team_owner_transfer('transfer-recipient', transfer_id)
     or not public.accept_platform_team_owner_transfer('transfer-recipient', transfer_id) then
    raise exception 'Transfer acceptance or idempotency failed';
  end if;
end $$;
do $$
begin
  if public.list_platform_team_owner_transfers('transfer-recipient') is distinct from '[]'::jsonb
     or public.platform_team_role('transfer-recipient') is distinct from 'platform_owner'
     or public.platform_team_role('platform-owner-fixture') is distinct from 'support_staff'
     or public.update_platform_team_member('platform-owner-fixture', 'transfer-recipient', null, 'removed') then
    raise exception 'Ownership swap did not take effect';
  end if;
end $$;
reset role;
do $$
begin
  if (select count(*)::text from public.platform_team_members where role = 'platform_owner' and status = 'active')
       is distinct from current_setting('teviq.test_owner_count_before_transfer')
     or (select count(*) from public.platform_team_member_audit where actor_user_id = 'transfer-recipient') <> 2 then
    raise exception 'Transfer must preserve owner count and audit exactly two changes';
  end if;
end $$;
set local role service_role;
do $$
declare
  events jsonb := public.list_platform_team_audit('transfer-recipient', null, null);
begin
  if events is null or not exists (
    select from jsonb_array_elements(events) as event
    where event->>'action' = 'platform.member.updated'
  ) or not exists (
    select from jsonb_array_elements(events) as event
    where event->>'action' = 'workspace.scope.revoked'
  ) or public.list_platform_team_audit('platform-owner-fixture', null, null) is not null then
    raise exception 'Expected both audit streams and denial for the former owner';
  end if;
end $$;
reset role;
do $$
begin
  if has_function_privilege('authenticated', 'public.list_platform_team_audit(text,timestamptz,uuid)', 'execute') then
    raise exception 'Client role should not execute platform audit RPC';
  end if;
end $$;
rollback;
