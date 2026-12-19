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
