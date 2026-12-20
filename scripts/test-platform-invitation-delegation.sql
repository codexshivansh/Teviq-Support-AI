-- Rollback-only verification. No provider calls or email.
do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  owner_id text := 'user_QaInviteOwner'||tag;
  peer_owner text := 'user_QaInvitePeerOwner'||tag;
  delegate_id text := 'user_QaInviteDelegate'||tag;
  other_delegate text := 'user_QaInviteDelegateOther'||tag;
  member_id text := 'user_QaInviteMember'||tag;
  rejected_id text := 'user_QaInviteRejected'||tag;
  fixture_email text := 'qa-'||tag||'@example.invalid';
  other_email text := 'other-'||tag||'@example.invalid';
  provider_simulator text := 'delivered+'||left(tag,20)||'@resend.dev';
  ends_at timestamptz := date_trunc('second',clock_timestamp())+interval '30 minutes';
  first_grant uuid;
  second_grant uuid;
  expiring_grant uuid;
  invitation uuid;
  replacement uuid;
  queued uuid;
  stale uuid;
  owner_invite uuid;
  lease uuid := gen_random_uuid();
  digest_one text := md5(tag||'one')||md5(tag||'one');
  digest_two text := md5(tag||'two')||md5(tag||'two');
  digest_three text := md5(tag||'three')||md5(tag||'three');
  digest_four text := md5(tag||'four')||md5(tag||'four');
  digest_five text := md5(tag||'five')||md5(tag||'five');
  digest_six text := md5(tag||'six')||md5(tag||'six');
  digest_seven text := md5(tag||'seven')||md5(tag||'seven');
  listed jsonb;
begin
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values(owner_id,'platform_owner','active',owner_id,tag,statement_timestamp()),
    (peer_owner,'platform_owner','active',owner_id,tag,statement_timestamp()),
    (delegate_id,'cofounder_admin','active',owner_id,tag,statement_timestamp()),
    (other_delegate,'cofounder_admin','active',owner_id,tag,statement_timestamp());

  set local role service_role;
  if public.grant_platform_invitation_delegation(delegate_id,other_delegate,'support_staff',ends_at) is not null
    or public.grant_platform_invitation_delegation(owner_id,delegate_id,'cofounder_admin',ends_at) is not null
    or public.reserve_platform_team_invitation(delegate_id,fixture_email,'support_staff',digest_one,null) is not null
    or public.list_platform_team_invitations(delegate_id,null) is not null
  then raise exception 'Implicit or escalating invitation authority'; end if;

  first_grant:=public.grant_platform_invitation_delegation(owner_id,delegate_id,'support_staff',ends_at);
  second_grant:=public.grant_platform_invitation_delegation(owner_id,other_delegate,'support_staff',ends_at);
  expiring_grant:=public.grant_platform_invitation_delegation(owner_id,delegate_id,'technical_admin',ends_at);
  -- The DO block shares one statement timestamp; model these calls as a subsequent read.
  reset role;
  update public.platform_invitation_delegations set granted_at=statement_timestamp()
    where id in (first_grant,second_grant,expiring_grant);
  set local role service_role;
  if first_grant is null or second_grant is null or expiring_grant is null
    or public.grant_platform_invitation_delegation(owner_id,delegate_id,'support_staff',ends_at) is distinct from first_grant
    or public.grant_platform_invitation_delegation(peer_owner,delegate_id,'support_staff',ends_at+interval '2 minutes') is not null
    or jsonb_array_length(public.read_platform_invitation_permissions(delegate_id))<>2
    or (public.list_platform_invitation_delegations(owner_id,delegate_id,null)->0) ? 'invitee_email'
  then raise exception 'Explicit owner grants, role boundaries or replay failed'; end if;

  owner_invite:=public.reserve_platform_team_invitation(owner_id,other_email,'support_staff',digest_three,null);
  invitation:=public.reserve_platform_team_invitation(delegate_id,fixture_email,'support_staff',digest_one,null);
  if owner_invite is null or invitation is null
    or public.reserve_platform_team_invitation(other_delegate,fixture_email,'support_staff',digest_four,null) is not null
    or public.reserve_platform_team_invitation(delegate_id,null,null,digest_four,owner_invite) is not null
    or public.revoke_platform_team_invitation(delegate_id,owner_invite)
    or public.reserve_platform_team_invitation(delegate_id,'test-unpermitted-'||fixture_email,'operations_manager',digest_four,null) is not null
    or public.revoke_platform_invitation_delegation(other_delegate,delegate_id,first_grant)
    or public.revoke_platform_invitation_delegation(owner_id,other_delegate,first_grant)
  then raise exception 'Duplicate, wrong role, or foreign invitation admitted'; end if;
  listed:=public.list_platform_team_invitations(delegate_id,null);
  if jsonb_array_length(listed)<>1 or listed->0->>'invitationId' is distinct from invitation::text
    or listed->0 ? 'credential_hash' or listed::text like '%'||other_email||'%'
  then raise exception 'Delegated listing disclosed foreign or secret information'; end if;

  replacement:=public.reserve_platform_team_invitation(delegate_id,null,null,digest_two,invitation);
  if replacement is null or public.accept_platform_team_invitation(member_id,array[fixture_email],digest_one)
    or public.accept_platform_team_invitation(member_id,array['wrong@example.invalid'],digest_two)
    or not public.accept_platform_team_invitation(member_id,array[upper(fixture_email)],digest_two)
    or public.accept_platform_team_invitation(rejected_id,array[fixture_email],digest_two)
  then raise exception 'Code replacement, verified email or single use failed'; end if;

  stale:=public.reserve_platform_team_invitation(delegate_id,'stale-'||fixture_email,'technical_admin',digest_four,null);
  queued:=public.queue_platform_team_invitation_email(delegate_id,provider_simulator,'support_staff',digest_five,null,
    provider_simulator,'{"fixture":true}'::jsonb);
  if stale is null or queued is null then raise exception 'Delegated reservation or outbox queue failed'; end if;
  if public.claim_platform_invitation_email(provider_simulator,lease) is distinct from queued
    then raise exception 'Delegated email was not claimed'; end if;
  if public.read_platform_invitation_email(queued,lease,provider_simulator) is null
    then raise exception 'Delegated email lease could not read the eligible invitation'; end if;

  if not public.revoke_platform_invitation_delegation(peer_owner,delegate_id,first_grant)
    then raise exception 'Platform Owner could not revoke the grant'; end if;
  if public.read_platform_invitation_email(queued,lease,provider_simulator) is not null
    or public.finish_platform_invitation_email(queued,lease,'queued',null)
    or public.accept_platform_team_invitation(rejected_id,array[provider_simulator],digest_five)
    or public.reserve_platform_team_invitation(delegate_id,null,null,digest_six,queued) is not null
    or public.list_platform_team_invitations(delegate_id,null)::text like '%'||provider_simulator||'%'
  then raise exception 'Revocation retained authority or exposed old invitation'; end if;
  owner_invite:=public.reserve_platform_team_invitation(peer_owner,provider_simulator,'support_staff',digest_six,null);
  if owner_invite is null then raise exception 'An unredeemable code blocked fresh Owner issuance'; end if;
  reset role;

  update public.platform_invitation_delegations set granted_at=clock_timestamp()-interval '1 hour',
    expires_at=clock_timestamp()-interval '1 minute' where id=expiring_grant;
  set local role service_role;
  if public.accept_platform_team_invitation(rejected_id,array['stale-'||fixture_email],digest_four)
    or public.read_platform_invitation_permissions(delegate_id) is distinct from '[]'::jsonb
    or public.list_platform_team_invitations(delegate_id,null) is not null
  then raise exception 'Delegation expiry revived a 48-hour credential'; end if;
  invitation:=public.reserve_platform_team_invitation(other_delegate,'suspended-'||fixture_email,'support_staff',digest_seven,null);
  if invitation is null then raise exception 'Second delegate could not invite'; end if;
  reset role;

  update public.platform_team_members set status='suspended' where user_id=other_delegate;
  update public.platform_team_members set status='active' where user_id=other_delegate;
  set local role service_role;
  if public.accept_platform_team_invitation(rejected_id,array['suspended-'||fixture_email],digest_seven)
    or public.read_platform_invitation_permissions(other_delegate) is distinct from '[]'::jsonb
  then raise exception 'Reactivation revived old delegation'; end if;
  reset role;

  if not exists(select from public.platform_team_members where user_id=member_id and role='support_staff'
      and verified_by=delegate_id and verification_reference='platform-invitation:'||replacement)
    or exists(select from public.platform_team_workspace_scopes where user_id=member_id)
    or not exists(select from public.platform_team_invitations where id=replacement and delegation_id=first_grant)
    or not exists(select from public.platform_team_invitation_audit where invitation_id=replacement
      and action='platform.invitation.accepted' and actor_user_id=member_id)
    or not exists(select from public.platform_invitation_delegations where id=first_grant and revoked_by=peer_owner and revoked_reason='owner_revoked')
    or not exists(select from public.platform_invitation_delegations where id=second_grant and revoked_reason='authority_changed'
      and revoked_by is null)
    or not exists(select from public.platform_invitation_email_outbox outbox where invitation_id=queued and state='needs_review'
      and encrypted_code is null and outbox.lease is null)
    or has_table_privilege('authenticated','public.platform_invitation_delegations','select')
    or has_function_privilege('authenticated','public.grant_platform_invitation_delegation(text,text,text,timestamptz)','execute')
  then raise exception 'Grant, privacy, audit or workspace isolation invariant failed'; end if;
end $$;
