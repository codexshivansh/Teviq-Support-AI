begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('qa-invite-receipt', 'QA Invite Receipt', 'fashion', 'English', true);
insert into public.platform_team_members (user_id, role, status, verified_by, verification_reference, verified_at)
values ('qa-invite-receipt-owner', 'platform_owner', 'active', 'fixture', 'fixture', now());

do $$
declare
  actor text := 'qa-invite-receipt-owner';
  brand text := 'qa-invite-receipt';
  workspace_invite uuid := gen_random_uuid();
  queued_invite uuid := gen_random_uuid();
  platform_invite uuid := gen_random_uuid();
  workspace_email uuid := gen_random_uuid();
  platform_email uuid := gen_random_uuid();
  unmatched_email uuid := gen_random_uuid();
  workspace_lease uuid := gen_random_uuid();
  platform_lease uuid := gen_random_uuid();
  recipient text := 'delivered+invite-receipt@resend.dev';
  bounce_recipient text := 'bounced+invite-receipt@resend.dev';
  receipt_time timestamptz := now();
begin
  insert into public.workspace_team_invitations
    (id, brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at)
  values
    (workspace_invite, brand, actor, recipient, 'viewer', replace(workspace_invite::text, '-', '') || repeat('a', 32),
      now(), now() + interval '48 hours'),
    (queued_invite, brand, actor, bounce_recipient, 'viewer', replace(queued_invite::text, '-', '') || repeat('a', 32),
      now(), now() + interval '48 hours');
  insert into public.platform_team_invitations
    (id, invitee_email, role, invited_by, credential_hash, created_at, expires_at)
  values
    (platform_invite, bounce_recipient, 'support_staff', actor,
      replace(platform_invite::text, '-', '') || repeat('b', 32), now(), now() + interval '48 hours');
  insert into public.workspace_invitation_email_outbox
    (invitation_id, encrypted_code, attempts, first_attempt_at, lease, lease_until)
  values
    (workspace_invite, '{"version":1}', 1, now(), workspace_lease, now() + interval '1 minute'),
    (queued_invite, '{"version":1}', 0, null, null, null);
  insert into public.platform_invitation_email_outbox
    (invitation_id, encrypted_code, attempts, first_attempt_at, lease, lease_until)
  values (platform_invite, '{"version":1}', 1, now(), platform_lease, now() + interval '1 minute');

  if public.record_invitation_email_delivery_event(
      'workspace-early', workspace_email, 'delivered', receipt_time, 'workspace', recipient
    ) is distinct from 'recorded'
    or public.invitation_email_delivery_review('workspace', brand, workspace_invite)->>'deliveryStatus' is not null
    or public.record_invitation_email_delivery_event(
      'workspace-early', workspace_email, 'delivered', receipt_time, 'workspace', recipient
    ) is distinct from 'replayed'
    or public.record_invitation_email_delivery_event(
      'workspace-early', workspace_email, 'bounced', receipt_time, 'workspace', recipient
    ) is distinct from 'conflict' then
    raise exception 'Early receipt incorrectly matched an unaccepted send or changed on replay';
  end if;

  if public.record_invitation_email_delivery_event(
      'wrong-recipient', workspace_email, 'bounced', receipt_time, 'workspace', bounce_recipient
    ) is distinct from 'ignored'
    or public.record_invitation_email_delivery_event(
      'wrong-kind', workspace_email, 'bounced', receipt_time, 'platform', recipient
    ) is distinct from 'ignored'
    or public.record_invitation_email_delivery_event(
      'older-than-send', workspace_email, 'bounced', receipt_time - interval '2 minutes', 'workspace', recipient
    ) is distinct from 'ignored'
    or public.record_invitation_email_delivery_event(
      'unmatched-provider', unmatched_email, 'bounced', receipt_time, 'workspace', recipient
    ) is distinct from 'recorded' then
    raise exception 'Early receipt admission did not respect exact invitation kind, simulator recipient and attempt time';
  end if;

  if not public.finish_workspace_invitation_email(workspace_invite, workspace_lease, 'accepted', workspace_email)
    or not public.finish_platform_invitation_email(platform_invite, platform_lease, 'accepted', platform_email) then
    raise exception 'Provider acceptance could not be recorded';
  end if;
  if public.record_invitation_email_delivery_event(
      'workspace-delayed', workspace_email, 'delayed', receipt_time + interval '1 second', 'workspace', recipient
    ) is distinct from 'recorded'
    or public.record_invitation_email_delivery_event(
      'platform-bounced', platform_email, 'bounced', receipt_time, 'platform', bounce_recipient
    ) is distinct from 'recorded' then
    raise exception 'Provider outcome could not be recorded after acceptance';
  end if;

  update public.workspace_team_invitations
  set accepted_at = now(), accepted_user_id = actor
  where id = workspace_invite;
  update public.workspace_team_invitations
  set revoked_at = now(), revoked_by = actor
  where id = queued_invite;
  update public.platform_team_invitations
  set revoked_at = now(), revoked_by = actor
  where id = platform_invite;

  if public.invitation_email_delivery_review('workspace', brand, workspace_invite) is distinct from
      jsonb_build_object('eventId', workspace_invite, 'state', 'accepted', 'attempts', 1,
        'deliveryStatus', 'delivered', 'deliveryAt', receipt_time)
    or public.invitation_email_delivery_review('platform', null, platform_invite)->>'deliveryStatus' is distinct from 'bounced'
    or public.invitation_email_delivery_review('workspace', 'foreign-qa', workspace_invite) is not null
    or public.invitation_email_delivery_review('workspace', brand, queued_invite) is not null
    or public.invitation_email_delivery_review('platform', brand, platform_invite) is not null
    or public.invitation_email_delivery_review('workspace', brand, platform_invite) is not null
    or exists (select from public.workspace_invitation_email_outbox where invitation_id = workspace_invite
        and (encrypted_code is not null or lease is not null))
    or exists (select from public.platform_invitation_email_outbox where invitation_id = platform_invite
        and (encrypted_code is not null or lease is not null)) then
    raise exception 'Exact terminal delivery review was lost, exposed across scopes, or includes an old payload';
  end if;

  if public.record_invitation_email_delivery_event(
      'platform-ambiguous', platform_email, 'delivered', receipt_time, 'platform', bounce_recipient
    ) is distinct from 'recorded' then
    raise exception 'Second signed outcome was not retained for review';
  end if;
  if public.invitation_email_delivery_review('platform', null, platform_invite)->>'deliveryStatus' is not null then
    raise exception 'Conflicting outcomes at the same provider instant must remain unresolved';
  end if;
  if has_table_privilege('service_role', 'public.invitation_email_delivery_events', 'INSERT')
    or has_function_privilege('authenticated', 'public.invitation_email_delivery_review(text,text,uuid)', 'EXECUTE')
    or has_function_privilege('anon',
      'public.record_invitation_email_delivery_event(text,uuid,text,timestamptz,text,text)', 'EXECUTE') then
    raise exception 'Invitation delivery evidence permissions are too broad';
  end if;
end;
$$;
rollback;
