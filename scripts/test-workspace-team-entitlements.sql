\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-seat-test', 'Team seat test', 'fashion', 'English', true);
do $$
begin
  if exists (
    select from information_schema.columns where table_schema='public'
      and table_name='client_workspace_owners' and column_name='provisioned_by_user_id'
  ) then
    insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
    values ('team-seat-owner', 'team-seat-test', 'team-seat-owner');
  else
    insert into public.client_workspace_owners (owner_user_id, brand_id)
    values ('team-seat-owner', 'team-seat-test');
  end if;
end $$;
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version, paid_until, trial_started_at, trial_ends_at, access_started_at)
values ('228f3986-1f35-4895-860d-4ac5b400a9ba', 'team-seat-test', 'team-seat-owner',
  'starter-test-v1', 'test-provider-plan', 99900, 'INR', '["widget"]', 30, 30000, 'test',
  now() + interval '1 day', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');

set local role service_role;
do $$
begin
  if exists (select from public.workspace_team_paid_entitlements('team-seat-test')) then
    raise exception 'A subscription without a verified paid cycle exposed seats';
  end if;
end $$;
reset role;

insert into public.ai_usage_cycles
  (id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance)
values ('01e70abb-2cd6-4b8d-88c3-28e38e200973', 'team-seat-test',
  '228f3986-1f35-4895-860d-4ac5b400a9ba', now() - interval '1 day',
  now() + interval '1 day', 'paid', 1000000);

do $$
declare
  expected record;
  actual record;
  seat_number integer;
  rejected boolean;
begin
  for expected in select * from (values
    ('starter-test-v1', 3, false, false),
    ('standard-test-v1', 5, true, false),
    ('growth-test-v1', 10, true, true)
  ) plans(version, seats, overrides, advanced) loop
    update public.billing_subscriptions set plan_version = expected.version where brand_id = 'team-seat-test';
    select * into strict actual from public.workspace_team_paid_entitlements('team-seat-test');
    if row(actual.plan_version, actual.seat_limit, actual.custom_permissions, actual.advanced_analytics)
       is distinct from row(expected.version, expected.seats, expected.overrides, expected.advanced) then
      raise exception 'Wrong seat entitlements for %', expected.version;
    end if;
    for seat_number in 1..(expected.seats - 1) loop
      if public.reserve_workspace_team_invitation(
        'team-seat-test', 'team-seat-owner',
        format('seat%s@example.com', seat_number), 'agent',
        lpad(to_hex(expected.seats * 100 + seat_number), 64, '0')
      ) is null then
        raise exception 'Available seat rejected for %', expected.version;
      end if;
    end loop;

    rejected := false;
    begin
      perform public.reserve_workspace_team_invitation(
        'team-seat-test', 'team-seat-owner', 'overflow@example.com', 'agent', repeat('f', 64)
      );
    exception when sqlstate 'PT409' then
      rejected := sqlerrm = 'team_seat_limit_reached';
    end;
    if not rejected then
      raise exception 'Seat limit was not enforced for %', expected.version;
    end if;

    update public.workspace_team_invitations
      set revoked_at = clock_timestamp(), revoked_by = 'team-seat-owner'
      where brand_id = 'team-seat-test' and revoked_at is null;
  end loop;
end $$;

-- Run the lifecycle assertions in a separate issuance window from the seat-limit fixtures.
update public.workspace_team_invitations
set created_at=created_at-interval '2 hours', expires_at=expires_at-interval '2 hours'
where brand_id='team-seat-test' and revoked_at is not null;

set local role service_role;
do $$
begin
  perform public.reserve_workspace_team_invitation(
    'team-seat-test', 'team-seat-owner', 'accept@example.com', 'manager', repeat('a',64)
  );
  if public.accept_workspace_team_invitation(repeat('a',64), 'invitee', array['other@example.com']) is not null then
    raise exception 'Mismatched address accepted';
  end if;
  if public.accept_workspace_team_invitation(repeat('a',64), 'invitee', array['accept@example.com'])
     is distinct from 'team-seat-test' then
    raise exception 'Verified invitation rejected';
  end if;
  if public.workspace_team_role('invitee', 'team-seat-test') is distinct from 'manager'
     or public.accept_workspace_team_invitation(repeat('a',64), 'another', array['accept@example.com']) is not null then
    raise exception 'Wrong role or reusable invitation';
  end if;
end $$;
reset role;

insert into public.workspace_team_invitations
  (brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at, revoked_at, revoked_by)
values
  ('team-seat-test', 'team-seat-owner', 'accept@example.com', 'agent', repeat('b',64),
   now() - interval '49 hours', now() - interval '1 hour', null, null),
  ('team-seat-test', 'team-seat-owner', 'accept@example.com', 'agent', repeat('c',64),
   now(), now() + interval '48 hours', now(), 'team-seat-owner'),
  ('team-seat-test', 'former-owner', 'accept@example.com', 'agent', repeat('d',64),
   now(), now() + interval '48 hours', null, null);

set local role service_role;
do $$
begin
  if public.accept_workspace_team_invitation(repeat('b',64), 'new-user', array['accept@example.com']) is not null
     or public.accept_workspace_team_invitation(repeat('c',64), 'new-user', array['accept@example.com']) is not null
     or public.accept_workspace_team_invitation(repeat('d',64), 'new-user', array['accept@example.com']) is not null then
    raise exception 'Expired, revoked or unauthorized invitation accepted';
  end if;
end $$;
reset role;

set local role service_role;
do $$
declare
  invitation_id uuid;
  pending jsonb;
begin
  invitation_id := public.reserve_workspace_team_invitation(
    'team-seat-test', 'team-seat-owner', 'revoke@example.com', 'viewer', repeat('e',64)
  );
  pending := public.list_workspace_team_pending_invitations('team-seat-owner', 'team-seat-test');
  if not pending @> jsonb_build_array(jsonb_build_object('id', invitation_id))
     or exists (
       select from jsonb_array_elements(pending) item
       where item ? 'token_hash' or item ? 'tokenHash'
     )
     or public.list_workspace_team_pending_invitations('invitee', 'team-seat-test') is not null
     or public.revoke_workspace_team_invitation('other-workspace', 'team-seat-owner', invitation_id)
     or public.revoke_workspace_team_invitation('team-seat-test', 'invitee', invitation_id) then
    raise exception 'Unexpected invitation visibility or revoke authority';
  end if;
  if not public.revoke_workspace_team_invitation('team-seat-test', 'team-seat-owner', invitation_id)
     or not public.revoke_workspace_team_invitation('team-seat-test', 'team-seat-owner', invitation_id)
     or public.accept_workspace_team_invitation(repeat('e',64), 'new-user', array['revoke@example.com']) is not null then
    raise exception 'Revocation failed or revoked token remained usable';
  end if;
  if public.list_workspace_team_pending_invitations('team-seat-owner', 'team-seat-test')
     @> jsonb_build_array(jsonb_build_object('id', invitation_id)) then
    raise exception 'Revoked invitation remained pending';
  end if;
end $$;
reset role;

do $$
declare
  original_id uuid;
  replacement_id uuid;
  envelope constant jsonb := '{"version":1,"ciphertext":"fixture"}';
  lease constant uuid := '08bf3301-8ba2-47fa-936b-c01dba7a0781';
  other_lease constant uuid := '08bf3301-8ba2-47fa-936b-c01dba7a0782';
begin
  if public.queue_workspace_team_invitation_email(
    'team-seat-test', 'team-seat-owner', repeat('bc',32), null,
    'customer@example.invalid', 'viewer', 'delivered@resend.dev', envelope
  ) is not null or has_table_privilege('authenticated', 'public.workspace_invitation_email_outbox', 'select')
    or has_table_privilege('service_role', 'public.workspace_invitation_email_outbox', 'select') then
    raise exception 'Invitation email outbox accepted an unapproved recipient or direct read';
  end if;

  original_id := public.queue_workspace_team_invitation_email(
    'team-seat-test', 'team-seat-owner', repeat('bc',32), null,
    'delivered@resend.dev', 'viewer', 'delivered@resend.dev', envelope
  );
  if original_id is null or not exists (
    select from public.workspace_invitation_email_outbox where invitation_id = original_id and encrypted_code = envelope
  ) then
    raise exception 'Invitation and outbox row were not saved together';
  end if;

  replacement_id := public.queue_workspace_team_invitation_email(
    'team-seat-test', 'team-seat-owner', repeat('bd',32), original_id,
    null, null, 'delivered@resend.dev', envelope
  );
  if replacement_id is null or replacement_id = original_id
     or exists (select from public.workspace_invitation_email_outbox where invitation_id = original_id)
     or not exists (select from public.workspace_invitation_email_outbox where invitation_id = replacement_id) then
    raise exception 'Invitation resend did not replace the encrypted queue entry';
  end if;
  if not public.list_workspace_team_pending_invitations('team-seat-owner', 'team-seat-test')
      @> jsonb_build_array(jsonb_build_object('id', replacement_id, 'emailDelivery', 'queued'))
     or public.list_workspace_team_pending_invitations('invitee', 'team-seat-test') is not null then
    raise exception 'Invitation delivery status escaped owner scope or was missing';
  end if;
  if public.claim_workspace_invitation_email('team-seat-test', 'delivered@resend.dev', lease)
      is distinct from replacement_id then
    raise exception 'Invitation email claim was not bound to the queued invitation';
  end if;
  if public.claim_workspace_invitation_email('team-seat-test', 'delivered@resend.dev', other_lease) is not null
    or public.read_workspace_invitation_email(replacement_id, other_lease, 'team-seat-test', 'delivered@resend.dev') is not null
    or public.read_workspace_invitation_email(replacement_id, lease, 'team-seat-test', 'delivered@resend.dev')->'encryptedCode' is distinct from envelope
    or public.finish_workspace_invitation_email(replacement_id, other_lease, 'needs_review', null) then
    raise exception 'Invitation email lease was not exclusive';
  end if;
  if not public.finish_workspace_invitation_email(replacement_id, lease, 'queued', null)
    or public.claim_workspace_invitation_email('team-seat-test', 'delivered@resend.dev', other_lease) is not null then
    raise exception 'Invitation email retry ignored its backoff';
  end if;
  perform public.revoke_workspace_team_invitation('team-seat-test', 'team-seat-owner', replacement_id);
  if exists (select from public.workspace_invitation_email_outbox where invitation_id = replacement_id) then
    raise exception 'Revoked invitation retained encrypted delivery payload';
  end if;
end $$;

set local role service_role;
do $$
declare
  original_id uuid;
  replacement_id uuid;
begin
  original_id := public.reserve_workspace_team_invitation(
    'team-seat-test', 'team-seat-owner', 'resend@example.com', 'viewer', repeat('ab',32)
  );
  if public.replace_workspace_team_invitation(
    'team-seat-test', 'invitee', original_id, repeat('cd',32)
  ) is not null then
    raise exception 'Non-owner replaced invitation';
  end if;
  replacement_id := public.replace_workspace_team_invitation(
    'team-seat-test', 'team-seat-owner', original_id, repeat('cd',32)
  );
  if replacement_id is null or replacement_id = original_id
     or public.accept_workspace_team_invitation(repeat('ab',32), 'resend-user', array['resend@example.com']) is not null
     or public.accept_workspace_team_invitation(repeat('cd',32), 'resend-user', array['resend@example.com'])
        is distinct from 'team-seat-test' then
    raise exception 'Invitation replacement did not invalidate exactly the old token';
  end if;
end $$;
reset role;

set local role service_role;
do $$
begin
  if public.change_workspace_team_member_role('team-seat-test', 'invitee', 'resend-user', 'admin')
     or public.change_workspace_team_member_role('team-seat-test', 'team-seat-owner', 'resend-user', 'owner')
     or not public.change_workspace_team_member_role('team-seat-test', 'team-seat-owner', 'resend-user', 'agent')
     or not public.change_workspace_team_member_role('team-seat-test', 'team-seat-owner', 'resend-user', 'agent') then
    raise exception 'Unexpected role change authorization';
  end if;
  if public.workspace_team_role('resend-user', 'team-seat-test') is distinct from 'agent'
     or public.list_workspace_team_member_audit('invitee', 'team-seat-test') is not null
     or jsonb_array_length(public.list_workspace_team_member_audit('team-seat-owner', 'team-seat-test')) is distinct from 1
     or public.list_workspace_team_member_audit('team-seat-owner', 'team-seat-test')->0->>'previous_role' is distinct from 'viewer' then
    raise exception 'Role or audit scope did not reflect the change';
  end if;
  if public.change_workspace_team_member_status('team-seat-test', 'invitee', 'resend-user', 'suspended')
     or public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'team-seat-owner', 'removed') then
    raise exception 'Unexpected authority for member status change';
  end if;
  if not public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'invitee', 'suspended') then
    raise exception 'Suspension failed';
  end if;
  if public.workspace_team_role('invitee', 'team-seat-test') is not null
     or not public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'invitee', 'active') then
    raise exception 'Reactivation failed';
  end if;
  if public.workspace_team_role('invitee', 'team-seat-test') is distinct from 'manager'
     or not public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'invitee', 'removed')
     or not public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'invitee', 'removed')
     or public.change_workspace_team_member_status('team-seat-test', 'team-seat-owner', 'invitee', 'active') then
    raise exception 'Unexpected membership lifecycle result';
  end if;
end $$;
reset role;

do $$
begin
  if (select count(*) from public.workspace_team_member_audit where brand_id = 'team-seat-test') <> 4 then
    raise exception 'Expected one audit entry per actual change';
  end if;
end $$;

insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('team-seat-test', 'read-viewer', 'viewer', 'active');
set local role service_role;
do $$
begin
  if not public.set_workspace_team_read_override(
    'team-seat-test', 'team-seat-owner', 'read-viewer', 'knowledge.read', true
  ) or public.set_workspace_team_read_override(
    'team-seat-test', 'read-viewer', 'resend-user', 'knowledge.read', true
  ) or public.set_workspace_team_read_override(
    'team-seat-test', 'team-seat-owner', 'read-viewer', 'billing.write', true
  ) then
    raise exception 'Unexpected override admission';
  end if;
  if not public.workspace_team_roster('team-seat-owner', 'team-seat-test')->'members'
       @> '[{"userId":"read-viewer","permissionOverrides":{"knowledge.read":true}}]'::jsonb
     or public.workspace_team_roster('read-viewer', 'team-seat-test') is not null
     or not public.workspace_team_read_allowed('team-seat-test', 'read-viewer', 'knowledge.read')
     or public.workspace_team_read_allowed('other', 'read-viewer', 'knowledge.read')
     or public.workspace_team_read_allowed('team-seat-test', 'read-viewer', 'billing.write')
     or public.list_workspace_team_member_audit('team-seat-owner', 'team-seat-test')->0->>'permission'
        is distinct from 'knowledge.read' then
    raise exception 'Override authority or audit assertion failed';
  end if;
end $$;
reset role;
update public.billing_subscriptions set plan_version = 'starter-test-v1' where brand_id = 'team-seat-test';
set local role service_role;
do $$
begin
  if public.workspace_team_read_allowed('team-seat-test', 'read-viewer', 'knowledge.read') then
    raise exception 'Override survived downgrade to Starter';
  end if;
end $$;
reset role;

update public.billing_subscriptions set review_required = true where brand_id = 'team-seat-test';
set local role service_role;
do $$
begin
  if exists (select from public.workspace_team_paid_entitlements('team-seat-test'))
     or public.workspace_team_roster('team-seat-owner', 'team-seat-test')->'paidEntitlements'
        is distinct from 'null'::jsonb then
    raise exception 'Billing review exposed paid seats';
  end if;

  if has_function_privilege('authenticated', 'public.workspace_team_paid_entitlements(text)', 'execute')
     or has_function_privilege('anon', 'public.workspace_team_paid_entitlements(text)', 'execute') then
    raise exception 'Direct client access to paid seats';
  end if;
end $$;
reset role;
rollback;
