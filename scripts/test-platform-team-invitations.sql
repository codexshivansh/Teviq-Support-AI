\set ON_ERROR_STOP on
begin;
insert into public.platform_team_members (user_id,role,status,verified_by,verification_reference,verified_at)
values ('platform-invite-test-owner','platform_owner','active','fixture','fixture',now()),
       ('platform-invite-test-staff','support_staff','active','fixture','fixture',now());
insert into public.platform_team_invitations (invitee_email,role,invited_by,credential_hash,created_at,expires_at)
values ('expired@example.invalid','support_staff','platform-invite-test-owner',repeat('f',64),
        now() - interval '72 hours',now() - interval '24 hours');
set local role service_role;
do $$
declare
  owner_id text := 'platform-invite-test-owner';
  staff_id text := 'platform-invite-test-staff';
  recipient text := 'platform-invite-test-recipient';
  email text := 'platform-invite@example.invalid';
  credential text := repeat('a',64);
  original uuid;
  replacement uuid;
begin
  if public.reserve_platform_team_invitation(staff_id,email,'support_staff',credential) is not null
     or public.reserve_platform_team_invitation(owner_id,email,'platform_owner',credential) is not null then
    raise exception 'Unauthorized invitation allowed';
  end if;
  if public.reserve_platform_team_invitation(owner_id,upper(email),'technical_admin',credential) is null
     or public.reserve_platform_team_invitation(owner_id,email,'support_staff',repeat('b',64)) is not null
     or public.accept_platform_team_invitation(recipient,array['wrong@example.invalid'],credential)
     or public.accept_platform_team_invitation(staff_id,array[email],credential)
     or public.accept_platform_team_invitation(owner_id,array[email],credential) then
    raise exception 'Invitation reservation or protections failed';
  end if;
  if not public.accept_platform_team_invitation(recipient,array[upper(email)],credential)
     or public.accept_platform_team_invitation('platform-invite-test-replay',array[email],credential) then
    raise exception 'Invitation acceptance or replay protection failed';
  end if;
  original := public.reserve_platform_team_invitation(owner_id,email,'support_staff',repeat('c',64));
  replacement := public.reserve_platform_team_invitation(owner_id,null,null,repeat('d',64),original);
  if replacement is null or replacement = original
     or public.reserve_platform_team_invitation(owner_id,null,null,repeat('e',64),original) is not null
     or public.accept_platform_team_invitation('platform-invite-old-link',array[email],repeat('c',64))
     or public.revoke_platform_team_invitation(staff_id,replacement) then
    raise exception 'Invitation resend or authorization protections failed';
  end if;
  if not public.revoke_platform_team_invitation(owner_id,replacement)
     or not public.revoke_platform_team_invitation(owner_id,replacement)
     or public.accept_platform_team_invitation('platform-invite-revoked-link',array[email],repeat('d',64)) then
    raise exception 'Invitation revocation or idempotency failed';
  end if;
  if public.accept_platform_team_invitation('platform-invite-expired-link',array['expired@example.invalid'],repeat('f',64))
     or public.reserve_platform_team_invitation(owner_id,'pending@example.invalid','operations_manager',repeat('0',64)) is null then
    raise exception 'Invitation expiry or pending reservation failed';
  end if;
end;
$$;
do $$
declare
  events jsonb := public.list_platform_team_invitations('platform-invite-test-owner',null);
  states text[];
begin
  select array_agg(distinct event->>'status' order by event->>'status') into states
    from jsonb_array_elements(events) event;
  if states is distinct from array['accepted','expired','pending','revoked']
     or events::text like '%' || repeat('a',64) || '%'
     or public.list_platform_team_invitations('platform-invite-test-staff',null) is not null then
    raise exception 'Invitation directory states, redaction or permissions failed';
  end if;
  if jsonb_array_length(public.list_platform_team_invitations(
       'platform-invite-test-owner',(events->0->>'invitationId')::uuid
     )) <> jsonb_array_length(events) - 1 then
    raise exception 'Invitation cursor did not advance';
  end if;
end;
$$;
reset role;
do $$
begin
  if not exists (
    select from public.platform_team_members
    where user_id = 'platform-invite-test-recipient' and role = 'technical_admin' and status = 'active'
  ) then raise exception 'Expected accepted staff membership'; end if;
end;
$$;
update public.platform_team_members
  set role = 'support_staff' where user_id = 'platform-invite-test-owner';
set local role service_role;
do $$
begin
  if public.accept_platform_team_invitation(
    'platform-invite-test-late-recipient', array['pending@example.invalid'], repeat('0',64)
  ) or public.list_platform_team_invitations('platform-invite-test-owner',null) is not null then
    raise exception 'Former owner authority survived demotion';
  end if;
end;
$$;
reset role;
do $$
begin
  if has_function_privilege('anon','public.reserve_platform_team_invitation(text,text,text,text,uuid)','execute')
     or has_function_privilege('authenticated','public.revoke_platform_team_invitation(text,uuid)','execute')
     or has_function_privilege('authenticated','public.list_platform_team_invitations(text,uuid)','execute')
     or has_function_privilege('authenticated','public.accept_platform_team_invitation(text,text[],text)','execute') then
    raise exception 'Client role can call platform invitations';
  end if;
end;
$$;
rollback;
