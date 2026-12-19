\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-test-a', 'Team test A', 'fashion', 'English', true),
       ('team-test-b', 'Team test B', 'fashion', 'English', true),
       ('team-test-inactive', 'Inactive team test', 'fashion', 'English', false);

do $$
begin
  if exists (
    select from information_schema.columns where table_schema='public'
      and table_name='client_workspace_owners' and column_name='provisioned_by_user_id'
  ) then
    insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
    values ('team-owner', 'team-test-a', 'team-owner');
  else
    insert into public.client_workspace_owners (owner_user_id, brand_id)
    values ('team-owner', 'team-test-a');
  end if;
end $$;

insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('team-test-a', 'team-member', 'agent', 'active'),
       ('team-test-b', 'team-owner', 'manager', 'active'),
       ('team-test-a', 'team-removed', 'admin', 'removed'),
       ('team-test-a', 'team-suspended', 'admin', 'suspended'),
       ('team-test-inactive', 'team-member', 'admin', 'active');

insert into public.chat_logs (brand_id, customer_id, channel)
values ('team-test-a', 'customer', 'whatsapp'), ('team-test-a', 'unassigned', 'widget'),
       ('team-test-b', 'customer', 'instagram'), ('team-test-b', 'customer', 'whatsapp'),
       ('team-test-b', 'customer', 'widget'), ('team-test-b', 'instagram-only', 'instagram');
update public.chat_logs set source = 'human_agent', actor_user_id = 'team-owner', reply = 'Manual reply'
where brand_id = 'team-test-a' and channel = 'whatsapp' and customer_id = 'customer';

set local role service_role;
do $$
begin
  if (select array_agg(brand_id || ':' || role order by brand_id)
      from public.list_workspace_team_access('team-owner'))
        is distinct from array['team-test-a:owner', 'team-test-b:manager']
     or (select array_agg(brand_id) from public.list_workspace_team_access('team-member'))
        is distinct from array['team-test-a']
     or exists (select 1 from public.list_workspace_team_access('team-suspended'))
     or exists (select 1 from public.list_workspace_team_access('team-removed')) then
    raise exception 'Workspace discovery scope assertion failed';
  end if;

  if public.workspace_team_roster('team-owner', 'team-test-a')->>'ownerUserId'
        is distinct from 'team-owner'
     or (select array_agg(member->>'userId' order by member->>'userId')
         from jsonb_array_elements(public.workspace_team_roster('team-owner', 'team-test-a')->'members') member)
        is distinct from array['team-member', 'team-suspended']
     or public.workspace_team_roster('team-member', 'team-test-a') is not null
     or public.workspace_team_roster('team-owner', 'team-test-b') is not null
     or public.workspace_team_roster('team-owner', 'team-test-missing') is not null then
    raise exception 'Workspace roster scope assertion failed';
  end if;

  if public.workspace_team_role('team-owner', 'team-test-a') is distinct from 'owner'
     or public.workspace_team_role('team-owner', 'team-test-b') is distinct from 'manager'
     or public.workspace_team_role('team-member', 'team-test-a') is distinct from 'agent'
     or public.workspace_team_role('team-member', 'team-test-b') is not null
     or public.workspace_team_role('team-member', 'team-test-inactive') is not null
     or public.workspace_team_role('team-member', 'team-test-missing') is not null
     or public.workspace_team_role('team-removed', 'team-test-a') is not null
     or public.workspace_team_role('team-suspended', 'team-test-a') is not null then
    raise exception 'Workspace role or isolation assertion failed';
  end if;
end
$$;
do $$
declare
  channel_name text;
begin
  foreach channel_name in array array['widget', 'whatsapp', 'instagram'] loop
    if public.set_workspace_team_conversation_handoff(
      'team-test-a', channel_name, 'customer', 'team-member', true
    ) is not null
       or public.set_workspace_team_conversation_handoff(
         'team-test-b', channel_name, 'customer', 'team-member', true
       ) is not null then
      raise exception 'Unassigned agent or cross-tenant handoff accepted';
    end if;
    if public.set_workspace_team_conversation_handoff(
      'team-test-b', channel_name, 'customer', 'team-owner', true
    )->>'owner_id' is distinct from 'team-owner' then
      raise exception 'Manager handoff lost attribution';
    end if;
  end loop;
  if public.set_workspace_team_conversation_handoff(
      'team-test-b', 'widget', 'missing-customer', 'team-owner', true
    ) is not null or public.set_workspace_team_conversation_handoff(
      'team-test-b', 'whatsapp', 'instagram-only', 'team-owner', false
    ) is not null or public.set_workspace_team_conversation_handoff(
      'team-test-a', 'instagram', 'instagram-only', 'team-owner', true
    ) is not null then
    raise exception 'Handoff must match an existing workspace, channel and conversation';
  end if;
  if (select count(*) from public.conversation_handoff_actions where brand_id = 'team-test-b') <> 3 then
    raise exception 'Expected one audited handoff per channel';
  end if;
end
$$;
do $$
begin
  if jsonb_array_length(public.list_workspace_conversation_assignees('team-test-a', 'team-owner'))
       is distinct from 2
     or public.list_workspace_conversation_assignees('team-test-a', 'team-member') is not null
     or public.list_workspace_conversation_assignees('team-test-b', 'team-member') is not null
     or has_function_privilege('authenticated', 'public.list_workspace_conversation_assignees(text,text)', 'execute') then
    raise exception 'Assignment directory scope assertion failed';
  end if;

  if not public.assign_workspace_team_conversation('team-test-a', 'whatsapp', 'customer', 'team-owner', 'team-member')
     or not public.assign_workspace_team_conversation('team-test-a', 'whatsapp', 'customer', 'team-owner', 'team-member')
     or public.assign_workspace_team_conversation('team-test-a', 'instagram', 'customer', 'team-owner', 'team-member')
     or public.assign_workspace_team_conversation('team-test-b', 'instagram', 'customer', 'team-owner', 'team-member')
     or public.assign_workspace_team_conversation('team-test-a', 'whatsapp', 'customer', 'team-member', null)
     or public.assign_workspace_team_conversation('team-test-a', 'whatsapp', 'customer', 'team-owner', 'team-suspended') then
    raise exception 'Invalid assignment scope or result';
  end if;
  if (select count(*) from public.conversation_handoff_actions
      where brand_id = 'team-test-a' and action_kind = 'assignment' and new_assignee_id = 'team-member') <> 1 then
    raise exception 'Expected a single assignment audit event';
  end if;
  if jsonb_array_length(public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-member', null, null, 'all', 1000
     )) is distinct from 1
     or public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-member', null, null, 'all', 1000
     )->0->>'actor_user_id' is distinct from 'team-owner'
     or jsonb_array_length(public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-member', null, null, 'unassigned', 1000
     )) is distinct from 0
     or public.list_workspace_team_conversation_rows(
       'team-test-b', 'team-member', null, null, 'all', 1000
     ) is not null
     or public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-owner', null, null, 'unassigned', 1000
     )->0->>'customer_id' is distinct from 'unassigned'
     or public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-owner', null, null, 'member:team-member', 1
     )->0->>'customer_id' is distinct from 'customer'
     or public.list_workspace_team_conversation_rows(
       'team-test-a', 'team-member', null, null, 'member:team-owner', 1000
     ) is not null
     or public.list_workspace_team_conversation_rows(
       'team-test-b', 'team-owner', null, null, 'member:team-member', 1000
     ) is not null then
    raise exception 'Conversation list returned records outside the allowed assignment scope';
  end if;
  if not public.workspace_team_agent_assigned('team-test-a', 'whatsapp', 'customer', 'team-member')
     or public.workspace_team_agent_assigned('team-test-a', 'instagram', 'customer', 'team-member')
     or public.set_workspace_team_conversation_handoff(
       'team-test-a', 'whatsapp', 'customer', 'team-member', true, true
     )->>'owner_id' is distinct from 'team-member'
     or public.set_workspace_team_conversation_handoff(
       'team-test-a', 'instagram', 'customer', 'team-member', true, true
     ) is not null
     or public.set_workspace_team_conversation_handoff(
       'team-test-a', 'whatsapp', 'customer', 'team-member', false, true
     ) is not null then
    raise exception 'Agent reply handoff authorization leaked or rejected an assignment';
  end if;
  if not public.change_workspace_team_member_status('team-test-a', 'team-owner', 'team-member', 'suspended') then
    raise exception 'Could not suspend assigned agent';
  end if;
  if exists (select from public.conversation_handoffs where brand_id = 'team-test-a' and assigned_user_id = 'team-member')
     or not exists (select from public.conversation_handoff_actions
       where brand_id = 'team-test-a' and action_kind = 'assignment' and previous_assignee_id = 'team-member') then
    raise exception 'Suspension failed to clear and audit assignment';
  end if;
  if public.list_workspace_team_conversation_rows(
    'team-test-a', 'team-member', null, null, 'all', 1000
  ) is not null then
    raise exception 'Suspended agent retained conversation access';
  end if;
end $$;

do $$
declare
  settings jsonb;
begin
  if public.update_workspace_brand_settings('team-test-b', 'team-owner', '{"welcome_title":"Denied"}') is not null
     or public.update_workspace_brand_settings('team-test-a', 'team-member', '{"welcome_title":"Denied"}') is not null
     or public.update_workspace_brand_settings('team-test-a', 'team-owner', '{"is_active":false}') is not null
     or has_function_privilege('authenticated', 'public.update_workspace_brand_settings(text,text,jsonb)', 'execute') then
    raise exception 'Unauthorized workspace brand settings update';
  end if;

  perform public.update_workspace_brand_settings('team-test-a', 'team-owner', '{"widget_appearance":{"first":true}}');
  settings := public.update_workspace_brand_settings('team-test-a', 'team-owner',
    '{"widget_appearance":{"second":true},"welcome_title":"Team settings"}');
  if settings->>'welcome_title' is distinct from 'Team settings'
     or not coalesce(settings->'widget_appearance' @> '{"first":true,"second":true}', false) then
    raise exception 'Workspace settings update omitted current appearance values';
  end if;

  settings := public.update_workspace_brand_settings('team-test-a', 'team-owner', '{"welcome_title":null}');
  if settings->'welcome_title' is distinct from 'null'::jsonb then
    raise exception 'Explicit null should clear the edited setting';
  end if;
end $$;
do $$
begin
  if public.confirm_workspace_team_setup('team-test-a', 'install', 'team-member') is not null
     or public.confirm_workspace_team_setup('team-test-b', 'install', 'team-owner') is not null
     or has_function_privilege('authenticated', 'public.confirm_workspace_team_setup(text,text,text)', 'execute') then
    raise exception 'Unauthorized setup progress write';
  end if;
  if public.confirm_workspace_team_setup('team-test-a', 'install', 'team-owner')->>'widget_installed_at' is null
     or public.confirm_workspace_team_setup('team-test-a', 'live', 'team-owner')->>'live_message_confirmed_at' is null then
    raise exception 'Workspace owner setup confirmation failed';
  end if;
end $$;
reset role;

do $$
declare
  client_role text;
begin
  foreach client_role in array array['anon', 'authenticated'] loop
    if has_table_privilege(client_role, 'public.workspace_team_members', 'select,insert,update,delete')
       or has_function_privilege(client_role, 'public.workspace_team_role(text,text)', 'execute')
       or has_function_privilege(client_role, 'public.list_workspace_team_access(text)', 'execute')
       or has_function_privilege(client_role, 'public.workspace_team_roster(text,text)', 'execute')
       or has_function_privilege(client_role, 'public.set_workspace_team_conversation_handoff(text,text,text,text,boolean,boolean)', 'execute') then
      raise exception 'Unexpected direct access for %', client_role;
    end if;
  end loop;
end
$$;

-- Changing membership or ownership must take effect on the next database read.
update public.workspace_team_members set status = 'suspended'
where brand_id = 'team-test-a' and user_id = 'team-member';
update public.client_workspace_owners set owner_user_id = 'team-new-owner'
where brand_id = 'team-test-a';

set local role service_role;
do $$
begin
  if public.workspace_team_role('team-member', 'team-test-a') is not null
     or public.workspace_team_roster('team-owner', 'team-test-a') is not null
     or public.workspace_team_roster('team-new-owner', 'team-test-a')->>'ownerUserId'
        is distinct from 'team-new-owner' then
    raise exception 'Workspace access changed but previous authority remained usable';
  end if;
end
$$;
reset role;

insert into public.instagram_connections (brand_id, instagram_user_id, access_token_encrypted)
values ('team-test-a', 'team-fixture-ig-a', 'fixture'), ('team-test-b', 'team-fixture-ig-b', 'fixture');
insert into public.whatsapp_connections (brand_id, phone_number_id, access_token_encrypted)
values ('team-test-a', 'team-fixture-wa-a', 'fixture'), ('team-test-b', 'team-fixture-wa-b', 'fixture');
set local role service_role;
do $$
begin
  if public.disconnect_workspace_team_channel('team-test-b', 'team-owner', 'instagram')
     or public.disconnect_workspace_team_channel('team-test-b', 'team-owner', 'whatsapp')
     or public.disconnect_workspace_team_channel('team-test-a', 'team-member', 'whatsapp')
     or public.disconnect_workspace_team_channel('team-test-a', 'team-owner', 'instagram')
     or has_function_privilege('authenticated', 'public.disconnect_workspace_team_channel(text,text,text)', 'execute') then
    raise exception 'Unauthorized channel disconnect';
  end if;
  if not public.disconnect_workspace_team_channel('team-test-a', 'team-new-owner', 'instagram')
     or not public.disconnect_workspace_team_channel('team-test-a', 'team-new-owner', 'instagram')
     or not public.disconnect_workspace_team_channel('team-test-a', 'team-new-owner', 'whatsapp')
     or not public.disconnect_workspace_team_channel('team-test-a', 'team-new-owner', 'whatsapp') then
    raise exception 'Owner channel disconnect was not idempotent';
  end if;
end $$;
reset role;
do $$
begin
  if exists (select 1 from public.instagram_connections where brand_id = 'team-test-a')
     or not exists (select 1 from public.instagram_connections where brand_id = 'team-test-b')
     or exists (select 1 from public.whatsapp_connections where brand_id = 'team-test-a' and is_active)
     or not exists (select 1 from public.whatsapp_connections where brand_id = 'team-test-b' and is_active) then
    raise exception 'Channel disconnect changed another workspace or failed to disconnect target';
  end if;
end $$;
set local role service_role;
do $$
declare
  wa jsonb := '{"brand_id":"team-test-b","phone_number_id":"team-fixture-wa-a","access_token_encrypted":"fixture"}';
  ig jsonb := '{"brand_id":"team-test-b","instagram_user_id":"team-fixture-ig-a","access_token_encrypted":"fixture","scopes":[]}';
begin
  if public.connect_workspace_team_channel('team-test-a', 'team-owner', 'whatsapp', wa) is not null
     or public.connect_workspace_team_channel('team-test-b', 'team-new-owner', 'instagram', ig) is not null
     or has_function_privilege('authenticated', 'public.connect_workspace_team_channel(text,text,text,jsonb)', 'execute') then
    raise exception 'Unauthorized channel connect';
  end if;
  if public.connect_workspace_team_channel('team-test-a', 'team-new-owner', 'whatsapp', wa)->>'brand_id'
       is distinct from 'team-test-a'
     or public.connect_workspace_team_channel('team-test-a', 'team-new-owner', 'instagram', ig)->>'brand_id'
       is distinct from 'team-test-a' then
    raise exception 'Connection persistence did not bind to the authoritative workspace';
  end if;
  begin
    perform public.connect_workspace_team_channel('team-test-a', 'team-new-owner', 'instagram',
      ig || '{"instagram_user_id":"team-fixture-ig-b"}');
    raise exception 'Foreign Instagram account was accepted';
  exception when unique_violation then null;
  end;
  perform public.disconnect_workspace_team_channel('team-test-a', 'team-new-owner', 'whatsapp');
  begin
    perform public.connect_workspace_team_channel('team-test-a', 'team-new-owner', 'whatsapp',
      wa || '{"phone_number_id":"team-fixture-wa-b"}');
    raise exception 'Foreign WhatsApp number was accepted';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'whatsapp_number_already_linked' then raise; end if;
  end;
end $$;
reset role;
set local role service_role;
do $$
declare
  operation_id constant uuid := '2c0b68d6-2396-4adc-ae7e-027f0228ae60';
  competing_id constant uuid := '2c0b68d6-2396-4adc-ae7e-027f0228ae61';
begin
  if public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-owner', repeat('a',64)) is not null
     or public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-member', repeat('a',64)) is not null then
    raise exception 'Revoked staff claimed a provider dispatch';
  end if;
  if public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-new-owner', repeat('a',64))->>'status'
      is distinct from 'claimed' then raise exception 'Owner could not claim a manual reply'; end if;
  if public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-new-owner', repeat('a',64))->>'status'
      is distinct from 'dispatching'
     or public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', competing_id, 'team-new-owner', repeat('b',64))->>'status'
      is distinct from 'conversation_busy'
     or public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-new-owner', repeat('b',64))->>'status'
      is distinct from 'request_conflict' then raise exception 'Reply deduplication or serialization failed'; end if;
  if not public.finish_workspace_manual_reply('team-test-a', operation_id, 'team-new-owner', 'fixture-message', 'Verified fixture reply')
    or public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', operation_id, 'team-new-owner', repeat('a',64))->>'messageId'
      is distinct from 'fixture-message' then raise exception 'Verified provider acceptance was not replayable'; end if;
  if public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', competing_id, 'team-new-owner', repeat('b',64))->>'status'
      is distinct from 'claimed'
     or not public.finish_workspace_manual_reply('team-test-a', competing_id, 'team-new-owner', null, null)
     or public.claim_workspace_manual_reply(
      'team-test-a', 'whatsapp', 'customer', competing_id, 'team-new-owner', repeat('b',64))->>'status'
      is distinct from 'uncertain'
     or has_function_privilege('authenticated', 'public.finish_workspace_manual_reply(text,uuid,text,text,text)', 'execute') then
    raise exception 'Uncertain reply was replayed or direct access allowed';
  end if;
end $$;
do $$
begin
  if not public.finish_workspace_manual_reply(
      'team-test-a', '2c0b68d6-2396-4adc-ae7e-027f0228ae60', 'team-new-owner', 'fixture-message', 'Verified fixture reply') then
    raise exception 'Verified reply finalization was not replayable';
  end if;
end $$;
reset role;
do $$
begin
  if (select count(*) from public.chat_logs where brand_id = 'team-test-a'
      and provider_message_id = 'fixture-message' and actor_user_id = 'team-new-owner'
      and reply = 'Verified fixture reply') <> 1 then
    raise exception 'Verified reply did not persist one attributed transcript';
  end if;
end $$;
insert into public.workspace_team_members(brand_id, user_id, role, status)
values ('team-test-a', 'transfer-recipient', 'admin', 'active'),
       ('team-test-a', 'transfer-alternate', 'manager', 'active');
set local role service_role;
do $$
declare
  first_request uuid;
  second_request uuid;
begin
  if public.request_workspace_ownership_transfer('team-test-a', 'team-owner', 'transfer-recipient') is not null
     or public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'team-member') is not null
     or public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'team-new-owner') is not null
     or has_function_privilege('authenticated', 'public.request_workspace_ownership_transfer(text,text,text)', 'execute') then
    raise exception 'Unauthorized workspace transfer request';
  end if;

  first_request := public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'transfer-recipient');
  if first_request is null or first_request is distinct from
      public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'transfer-recipient')
     or public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'transfer-alternate') is not null
     or public.cancel_workspace_ownership_transfer('team-test-b', 'transfer-recipient', first_request)
     or public.cancel_workspace_ownership_transfer('team-test-a', 'transfer-alternate', first_request)
     or not public.cancel_workspace_ownership_transfer('team-test-a', 'transfer-recipient', first_request) then
    raise exception 'Workspace transfer request scope, replay or cancellation failed';
  end if;

  second_request := public.request_workspace_ownership_transfer('team-test-a', 'team-new-owner', 'transfer-alternate');
  if second_request is null or second_request = first_request
     or public.workspace_team_role('team-new-owner','team-test-a') is distinct from 'owner'
     or public.workspace_team_role('transfer-alternate','team-test-a') is distinct from 'manager' then
    raise exception 'Workspace transfer request changed ownership or blocked a valid replacement';
  end if;
end $$;
reset role;
rollback;
