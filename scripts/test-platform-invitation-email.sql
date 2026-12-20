\set ON_ERROR_STOP on
begin;
insert into public.platform_team_members (user_id,role,status,verified_by,verification_reference,verified_at)
values ('platform-email-test-owner','platform_owner','active','fixture','fixture',now());
set local role service_role;
do $$
declare
  owner_id text := 'platform-email-test-owner';
  recipient text := 'delivered+platform-qa@resend.dev';
  credential text := repeat('1',64);
  envelope jsonb := '{"version":1}'::jsonb;
  lease uuid := gen_random_uuid();
  invitation uuid;
  replacement uuid;
begin
  if public.queue_platform_team_invitation_email(owner_id,'other@example.invalid','support_staff',credential,null,recipient,envelope) is not null then
    raise exception 'Allowed non-simulator recipient';
  end if;
  invitation := public.queue_platform_team_invitation_email(owner_id,recipient,'support_staff',credential,null,recipient,envelope);
  if invitation is null then raise exception 'Invitation not queued'; end if;
  if not exists (
    select from jsonb_array_elements(public.list_platform_team_invitations(owner_id,null)) entry
    where entry->>'invitationId' = invitation::text and entry->>'emailState' = 'queued'
  ) then raise exception 'Missing queued state in invitation list'; end if;
  if public.claim_platform_invitation_email(recipient,lease) is distinct from invitation
     or public.claim_platform_invitation_email(recipient,gen_random_uuid()) is not null then
    raise exception 'Expected exclusive lease';
  end if;
  if public.read_platform_invitation_email(invitation,gen_random_uuid(),recipient) is not null
     or public.read_platform_invitation_email(invitation,lease,recipient)->>'tokenHash' is distinct from credential then
    raise exception 'Payload read did not respect lease';
  end if;
  if not public.finish_platform_invitation_email(invitation,lease,'accepted',gen_random_uuid()) then
    raise exception 'Provider result was not recorded';
  end if;
  if public.read_platform_invitation_email(invitation,lease,recipient) is not null then
    raise exception 'Provider result did not clear payload';
  end if;
  if not exists (
    select from jsonb_array_elements(public.list_platform_team_invitations(owner_id,null)) entry
    where entry->>'invitationId' = invitation::text and entry->>'emailState' = 'accepted'
  ) then raise exception 'Missing provider acknowledgment in invitation list'; end if;
  replacement := public.queue_platform_team_invitation_email(owner_id,null,null,repeat('2',64),invitation,recipient,envelope);
  lease := gen_random_uuid();
  if replacement is null or public.claim_platform_invitation_email(recipient,lease) is distinct from replacement then
    raise exception 'Replacement not queued';
  end if;
  if not public.revoke_platform_team_invitation(owner_id,replacement) then
    raise exception 'Revocation failed';
  end if;
  if public.read_platform_invitation_email(replacement,lease,recipient) is not null then
    raise exception 'Revocation did not fence queued payload';
  end if;
end;
$$;
reset role;
do $$
begin
  if exists (
    select from public.platform_invitation_email_outbox outbox
    join public.platform_team_invitations invite on invite.id = outbox.invitation_id
    where invite.invited_by='platform-email-test-owner'
      and (outbox.state <> 'accepted' or outbox.encrypted_code is not null
        or outbox.lease is not null or outbox.provider_id is null)
  )
     or has_function_privilege('authenticated','public.read_platform_invitation_email(uuid,uuid,text)','execute') then
    raise exception 'Platform invitation email queue exposed or uncleared';
  end if;
end;
$$;
rollback;
