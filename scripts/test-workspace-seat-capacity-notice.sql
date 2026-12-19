do $$
declare
  invited text := 'qa-seat-capacity-' || gen_random_uuid();
  reactivated text := invited || '-reactivated';
  unpaid text := invited || '-unpaid';
  owner_id text := invited || '-owner';
  next_owner text := owner_id || '-new';
  member_id text := invited || '-member';
  invitation_id uuid;
  invitation_notice uuid;
  reactivation_notice uuid;
  active_lease uuid := gen_random_uuid();
  other_lease uuid := gen_random_uuid();
  now_at timestamptz := statement_timestamp();
  claim jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (invited,'Invitation capacity QA','fashion','English',true),
    (reactivated,'Reactivation capacity QA','fashion','English',true),
    (unpaid,'Unpaid capacity QA','fashion','English',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
  values (owner_id,invited,invited || '-provisioner'),(owner_id,reactivated,reactivated || '-provisioner'),
    (owner_id,unpaid,unpaid || '-provisioner');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,currency,
    features,max_calls_per_day,max_tokens_per_day,consent_version,paid_until,trial_started_at,trial_ends_at,access_started_at)
  select gen_random_uuid(),brand,brand || '-payer','starter-test-v1','fixture',99900,'INR','["widget"]',
    30,30000,'fixture',now_at+interval '1 day',now_at-interval '43 days',now_at-interval '40 days',now_at-interval '43 days'
  from unnest(array[invited,reactivated,unpaid]) brand;
  insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
  select gen_random_uuid(),brand_id,id,now_at-interval '29 days',paid_until,'paid',1000000
  from public.billing_subscriptions where brand_id in (invited,reactivated);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (reactivated,member_id,'agent','suspended'), (reactivated,member_id || '-active','manager','active'),
         (unpaid,member_id,'agent','active'), (unpaid,member_id || '-active','manager','active');
  insert into public.workspace_team_invitations(brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
  values (unpaid,owner_id,'capacity-unpaid@example.invalid','agent',repeat('a',64),now_at,now_at+interval '48 hours');

  set local role service_role;
  perform public.reserve_workspace_team_invitation(invited,owner_id,'capacity-first@example.invalid','agent',repeat('b',64));
  if public.page_workspace_team_activity(owner_id,null)->'activity' @>
      '[{"kind":"seat_capacity_reached","workspaceName":"Invitation capacity QA"}]'::jsonb
  then raise exception 'Capacity notice existed before the last seat was claimed'; end if;
  invitation_id := public.reserve_workspace_team_invitation(invited,owner_id,'capacity-last@example.invalid','agent',repeat('c',64));
  if invitation_id is null then raise exception 'The last seat could not be reserved'; end if;
  reset role;

  select id into strict invitation_notice from public.workspace_team_capacity_notices where brand_id=invited;
  set local role service_role;
  if not public.page_workspace_team_activity(owner_id,null)->'activity' @> jsonb_build_array(jsonb_build_object(
    'id','seat-capacity:' || invitation_notice,'kind','seat_capacity_reached','workspaceName','Invitation capacity QA','read',false))
    or public.page_workspace_team_activity(member_id,null)->'activity' @>
      '[{"kind":"seat_capacity_reached","workspaceName":"Invitation capacity QA"}]'::jsonb
  then raise exception 'Capacity activity escaped recipient scope'; end if;
  if public.mark_workspace_team_activity_read(member_id,'seat-capacity:' || invitation_notice)
    or not public.mark_workspace_team_activity_read(owner_id,'seat-capacity:' || invitation_notice)
  then raise exception 'Capacity activity read action escaped recipient scope'; end if;
  if not public.page_workspace_team_activity(owner_id,null)->'activity' @> jsonb_build_array(jsonb_build_object(
      'id','seat-capacity:' || invitation_notice,'read',true))
  then raise exception 'Capacity activity did not retain its receipt'; end if;

  if public.claim_workspace_member_email(invited,member_id,other_lease) is not null then
    raise exception 'A non-owner claimed the capacity notice';
  end if;
  claim := public.claim_workspace_member_email(invited,owner_id,active_lease);
  if claim->>'id' is distinct from invitation_notice::text or claim->>'kind' is distinct from 'seat_capacity_reached'
     or not public.confirm_workspace_capacity_email_lease(invited,owner_id,invitation_notice,active_lease)
     or public.confirm_workspace_capacity_email_lease(invited,owner_id,invitation_notice,other_lease)
     or public.claim_workspace_member_email(invited,owner_id,other_lease) is not null
  then raise exception 'Capacity notice lease was missing, ambiguous or reusable'; end if;
  if not public.revoke_workspace_team_invitation(invited,owner_id,invitation_id)
  then raise exception 'Could not release the reserved invitation'; end if;
  if public.confirm_workspace_capacity_email_lease(invited,owner_id,invitation_notice,active_lease)
  then raise exception 'Releasing an invitation did not suppress the queued capacity email'; end if;
  perform public.reserve_workspace_team_invitation(invited,owner_id,'capacity-refilled@example.invalid','agent',repeat('d',64));

  if not public.change_workspace_team_member_status(reactivated,owner_id,member_id,'active')
  then raise exception 'The last seat could not be reactivated'; end if;
  reset role;
  select id into strict reactivation_notice from public.workspace_team_capacity_notices where brand_id=reactivated;
  set local role service_role;
  claim := public.claim_workspace_member_email(reactivated,owner_id,active_lease);
  if claim->>'id' is distinct from reactivation_notice::text then raise exception 'Missing reactivation notice'; end if;
  reset role;
  update public.client_workspace_owners set owner_user_id=next_owner where brand_id=reactivated;
  set local role service_role;
  if public.confirm_workspace_capacity_email_lease(reactivated,owner_id,reactivation_notice,active_lease)
     or public.page_workspace_team_activity(owner_id,null)->'activity' @>
       '[{"kind":"seat_capacity_reached","workspaceName":"Reactivation capacity QA"}]'::jsonb
     or public.mark_workspace_team_activity_read(next_owner,'seat-capacity:' || reactivation_notice)
  then raise exception 'Capacity notice survived an owner change or moved to a different recipient'; end if;
  reset role;

  if (select count(*) from public.workspace_team_capacity_notices where brand_id=invited) <> 1
     or exists(select from public.workspace_team_capacity_notices where brand_id=unpaid)
     or (select count(*) from public.workspace_member_email_outbox
         where capacity_notice_id in (invitation_notice,reactivation_notice) and state='needs_review'
           and provider_id is null and lease is null) <> 2
  then raise exception 'Seat notices duplicated, queued without a paid cycle, or retained a stale lease'; end if;
  if has_table_privilege('anon','public.workspace_team_capacity_notices','select')
     or has_table_privilege('authenticated','public.workspace_team_capacity_notices','select')
     or has_function_privilege('authenticated','public.confirm_workspace_capacity_email_lease(text,text,uuid,uuid)','execute')
     or not has_function_privilege('service_role','public.confirm_workspace_capacity_email_lease(text,text,uuid,uuid)','execute')
  then raise exception 'Seat notice storage or lease escaped server-only access'; end if;
end $$;
