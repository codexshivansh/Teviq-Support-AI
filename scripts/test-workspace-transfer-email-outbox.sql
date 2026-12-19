-- Execute within an isolated staging rollback transaction.
do $$
<<fixture>>
declare
  brand text := 'qa-transfer-email-' || gen_random_uuid();
  owner_id text := 'user_fixture_owner';
  nominee text := 'user_fixture_nominee';
  first_transfer uuid := gen_random_uuid();
  second_transfer uuid := gen_random_uuid();
  lease_id uuid := gen_random_uuid();
  payload jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Transfer Email Fixture','fashion','English',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
  values (brand,owner_id,owner_id);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,nominee,'agent','active');
  insert into public.workspace_ownership_transfer_requests(id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at)
  values (first_transfer,brand,owner_id,nominee,now(),now()+interval '1 day');

  set local role service_role;
  if public.claim_workspace_member_email(brand,'outsider',lease_id) is not null then
    raise exception 'Unrelated recipient claimed a transfer email';
  end if;
  payload := public.claim_workspace_member_email(brand,nominee,lease_id);
  if payload->>'kind' is distinct from 'ownership_transfer_received'
     or payload ? 'recipient_user_id'
     or not public.finish_workspace_member_email((payload->>'id')::uuid,lease_id,'accepted',gen_random_uuid())
  then raise exception 'Nominee could not claim the minimal transfer notice'; end if;
  reset role;

  update public.workspace_ownership_transfer_requests
  set cancelled_at=now(),cancelled_by=owner_id where id=first_transfer;
  update public.workspace_ownership_transfer_requests
  set cancelled_at=now(),cancelled_by=owner_id where id=first_transfer;
  set local role service_role;
  payload := public.claim_workspace_member_email(brand,owner_id,lease_id);
  if payload->>'kind' is distinct from 'ownership_transfer_cancelled' then
    raise exception 'Closed transfer returned a stale request notice';
  end if;
  reset role;

  insert into public.workspace_ownership_transfer_requests(id,brand_id,owner_user_id,recipient_user_id,created_at,expires_at)
  values (second_transfer,brand,owner_id,nominee,now(),now()+interval '1 day');
  update public.workspace_ownership_transfer_requests set accepted_at=now() where id=second_transfer;
  insert into public.workspace_team_member_audit
    (brand_id,actor_user_id,member_user_id,previous_status,new_status,previous_role,new_role,occurred_at)
  values (brand,nominee,nominee,'active','active','manager','owner',now()),
    (brand,nominee,owner_id,'active','removed','owner','viewer',now());

  if (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.brand_id=fixture.brand and outbox.transfer_kind='ownership_transfer_cancelled') <> 2
    or (select count(*) from public.workspace_member_email_outbox outbox
        where outbox.brand_id=fixture.brand and outbox.transfer_kind='ownership_transfer_accepted') <> 2
    or exists (select 1 from public.workspace_member_email_outbox outbox
      where outbox.brand_id=fixture.brand and outbox.audit_id is not null)
  then raise exception 'Transfer replay or duplicate owner notices changed the queue'; end if;
end $$;

do $$
<<fixture>>
declare
  brand text := 'qa-transfer-email-fence-' || gen_random_uuid();
  later_brand text := 'qa-transfer-email-owner-' || gen_random_uuid();
  owner_id text := 'user_fixture_transfer_owner';
  nominee text := 'user_fixture_transfer_nominee';
  next_owner text := 'user_fixture_next_owner';
  lease_id uuid := gen_random_uuid();
  transfer uuid;
  later_transfer uuid;
  notice_id uuid;
  payload jsonb;
begin
  if has_function_privilege('anon', 'public.confirm_workspace_transfer_email_lease(text,text,uuid,uuid)', 'execute')
    or has_function_privilege('authenticated', 'public.confirm_workspace_transfer_email_lease(text,text,uuid,uuid)', 'execute')
    or has_function_privilege('service_role', 'public.workspace_transfer_request_is_current(uuid,timestamptz)', 'execute')
  then raise exception 'Transfer email checks expose a direct client entry point'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Transfer Email Fence Fixture','fashion','English',true),
         (later_brand,'Transfer Email Ownership Fixture','fashion','English',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
  values (brand,owner_id,owner_id),(later_brand,next_owner,next_owner);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,nominee,'agent','active'),(later_brand,nominee,'agent','active');

  set local role service_role;
  transfer := public.request_workspace_ownership_transfer(brand,owner_id,nominee);
  later_transfer := public.request_workspace_ownership_transfer(later_brand,next_owner,nominee);
  if transfer is null or later_transfer is null then raise exception 'Could not queue fixture nominations'; end if;
  payload := public.claim_workspace_member_email(brand,nominee,lease_id);
  notice_id := (payload->>'id')::uuid;
  if payload->>'kind' is distinct from 'ownership_transfer_received'
    or public.confirm_workspace_transfer_email_lease(brand,nominee,notice_id,gen_random_uuid())
    or public.confirm_workspace_transfer_email_lease(brand,owner_id,notice_id,lease_id)
    or not public.confirm_workspace_transfer_email_lease(brand,nominee,notice_id,lease_id)
  then raise exception 'A current transfer lease was rejected or matched to the wrong recipient'; end if;

  if not public.change_workspace_team_member_status(brand,owner_id,nominee,'suspended')
  then raise exception 'Could not suspend the fixture nominee'; end if;
  if public.confirm_workspace_transfer_email_lease(brand,nominee,notice_id,lease_id)
  then raise exception 'The original email lease survived suspension'; end if;
  if public.finish_workspace_member_email(notice_id,lease_id,'accepted',gen_random_uuid())
  then raise exception 'A suppressed email recorded a provider receipt'; end if;
  if public.claim_workspace_member_email(brand,owner_id,lease_id) is not null
  then raise exception 'A stale pending transfer notice was claimed by the owner'; end if;
  payload := public.claim_workspace_member_email(brand,nominee,lease_id);
  if payload->>'kind' is distinct from 'membership_status_changed' or payload->>'status' is distinct from 'suspended'
  then raise exception 'The suspension notice was lost while suppressing the nomination'; end if;
  reset role;

  update public.client_workspace_owners set owner_user_id = 'user_fixture_other_owner'
  where brand_id = later_brand and owner_user_id = next_owner;
  set local role service_role;
  if public.claim_workspace_member_email(later_brand,nominee,lease_id) is not null
    or public.claim_workspace_member_email(later_brand,next_owner,lease_id) is not null
  then raise exception 'An already queued nomination survived an owner change'; end if;
  reset role;

  if (select count(*) from public.workspace_member_email_outbox outbox
    where outbox.transfer_id in (transfer,later_transfer) and outbox.state = 'needs_review'
      and outbox.lease is null and outbox.provider_id is null) <> 4
  then raise exception 'Stale outbox records did not retain accurate terminal evidence'; end if;
end $$;
