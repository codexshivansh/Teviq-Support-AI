\set ON_ERROR_STOP on
begin;
insert into public.platform_team_members (user_id,role,status,verified_by,verification_reference,verified_at)
values ('platform-invite-audit-owner','platform_owner','active','fixture','fixture',now()),
       ('platform-invite-audit-staff','support_staff','active','fixture','fixture',now());
set local role service_role;
do $$
declare
  owner_id text := 'platform-invite-audit-owner';
  email text := 'platform-audit@example.invalid';
  first_id uuid;
  replacement_id uuid;
begin
  first_id := public.reserve_platform_team_invitation(owner_id,email,'support_staff',repeat('1',64));
  replacement_id := public.reserve_platform_team_invitation(owner_id,null,null,repeat('2',64),first_id);
  if replacement_id is null then raise exception 'Replacement failed'; end if;
  perform set_config('teviq.invitation_audit_first_id',first_id::text,true);
  perform set_config('teviq.invitation_audit_replacement_id',replacement_id::text,true);
  if not public.accept_platform_team_invitation('platform-invite-audit-recipient',array[email],repeat('2',64))
     or public.accept_platform_team_invitation('platform-invite-audit-replay',array[email],repeat('2',64)) then
    raise exception 'Acceptance or replay denial failed';
  end if;
end;
$$;
do $$
declare
  events jsonb := public.list_platform_team_audit('platform-invite-audit-owner',null,null);
  actions text[];
begin
  select array_agg(event->>'action' order by event->>'action') into actions
    from jsonb_array_elements(events) event where event->>'action' like 'platform.invitation.%'
      and event->>'invitationId' in (current_setting('teviq.invitation_audit_first_id'),
        current_setting('teviq.invitation_audit_replacement_id'));
  if actions is distinct from array[
    'platform.invitation.accepted','platform.invitation.created','platform.invitation.replaced','platform.invitation.revoked'
  ] or events::text like '%platform-audit@example.invalid%' or events::text like '%' || repeat('1',64) || '%'
    or public.list_platform_team_audit('platform-invite-audit-staff',null,null) is not null then
    raise exception 'Audit actions, actor authorization or payload redaction failed';
  end if;
  if not exists (
    select from jsonb_array_elements(events) event
    where event->>'action' = 'platform.invitation.accepted'
      and event->>'actorId' = 'platform-invite-audit-recipient' and event ? 'invitationId'
  ) then raise exception 'Acceptance attribution missing'; end if;
end;
$$;
reset role;
do $$
begin
  if has_table_privilege('authenticated','public.platform_team_invitation_audit','select') then
    raise exception 'Client role can read invitation audit table';
  end if;
end;
$$;
rollback;
