-- Execute within a rollback transaction against isolated staging.
do $$
<<fixture>>
declare
  brand text := 'qa-expiry-email-' || gen_random_uuid();
  inviter text := 'user_expiry_owner';
  recipient text := 'user_expiry_recipient';
  expired uuid := gen_random_uuid();
  accepted uuid := gen_random_uuid();
  revoked uuid := gen_random_uuid();
  transfer uuid := gen_random_uuid();
  lease_id uuid := gen_random_uuid();
  payload jsonb;
begin
  if has_function_privilege('service_role','public.enqueue_workspace_email_expiries(text,text,timestamptz)','execute')
  then raise exception 'Worker can bypass scoped claim to enqueue expiries'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'QA Expiry Emails','fashion','English',true);
  insert into public.workspace_team_invitations(id,brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
  select id,brand,inviter,id||'@example.invalid','agent',
    replace(id::text,'-','') || replace(id::text,'-',''),started,started+interval '48 hours'
  from (values (expired,now()-interval '49 hours'),(accepted,now()-interval '1 hour'),(revoked,now()-interval '1 hour')) seed(id,started);
  insert into public.workspace_ownership_transfer_requests(id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at)
  values (transfer,brand,inviter,recipient,now()-interval '25 hours',now()-interval '1 hour');

  update public.workspace_team_invitations set accepted_at=now(),accepted_user_id=recipient where id=accepted;
  update public.workspace_team_invitations set revoked_at=now(),revoked_by=inviter where id in (revoked,expired);

  set local role service_role;
  if public.claim_workspace_member_email(brand,'outsider',lease_id) is not null then
    raise exception 'Unrelated recipient materialized expiry email';
  end if;
  payload := public.claim_workspace_member_email(brand,recipient,lease_id);
  if payload->>'kind' is distinct from 'invitation_accepted'
     or payload ? 'email' or payload ? 'token_hash'
     or not public.finish_workspace_member_email((payload->>'id')::uuid,lease_id,'accepted',gen_random_uuid())
  then raise exception 'Accepted invitation notice was missing or contained private fields'; end if;
  payload := public.claim_workspace_member_email(brand,recipient,lease_id);
  if payload->>'kind' is distinct from 'ownership_transfer_expired'
     or not public.finish_workspace_member_email((payload->>'id')::uuid,lease_id,'accepted',gen_random_uuid())
     or public.claim_workspace_member_email(brand,recipient,lease_id) is not null
  then raise exception 'Transfer expiry was missing, duplicated, or returned a stale request'; end if;
  perform public.claim_workspace_member_email(brand,inviter,lease_id);
  reset role;

  if (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.invitation_id=expired and outbox.invitation_kind='invitation_expired'
        and outbox.recipient_user_id=inviter) <> 1
    or exists (select 1 from public.workspace_member_email_outbox outbox
      where outbox.invitation_id=expired and outbox.invitation_kind='invitation_revoked')
    or (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.invitation_id=accepted and outbox.invitation_kind='invitee_joined') <> 1
    or (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.invitation_id=revoked and outbox.invitation_kind='invitation_revoked') <> 1
    or (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.transfer_id=transfer and outbox.transfer_kind='ownership_transfer_expired') <> 2
  then raise exception 'Expiry recipient scope or terminal state deduplication failed'; end if;
end $$;
