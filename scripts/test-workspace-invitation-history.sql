do $$
declare
  workspace text := 'qa-invitation-history-' || gen_random_uuid();
  other text := workspace || '-other';
  owner_id text := workspace || '-owner';
  other_owner text := workspace || '-other-owner';
  recipient text := workspace || '-recipient';
  cycle_id uuid := gen_random_uuid();
  expired_id uuid := gen_random_uuid();
  foreign_id uuid := gen_random_uuid();
  original uuid;
  replacement uuid;
  revoked uuid;
  payload jsonb;
  older jsonb;
  anchor uuid;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (workspace,'Invitation history fixture','fashion','English',true),
         (other,'Foreign invitation history fixture','fashion','English',true);
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
  values (owner_id,workspace,owner_id),(other_owner,other,other_owner);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,paid_until,
    trial_started_at,trial_ends_at,access_started_at)
  values (cycle_id,workspace,owner_id,'starter-test-v1','fixture',99900,'INR','["widget"]',30,30000,'fixture',
    now()+interval '1 day',now()-interval '43 days',now()-interval '40 days',now()-interval '43 days');
  insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,cycle_kind,included_allowance)
  values (gen_random_uuid(),workspace,cycle_id,now()-interval '29 days',now()+interval '1 day','paid',1000000);

  insert into public.workspace_team_invitations(id,brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
  values (expired_id,workspace,owner_id,'expired@example.test','agent',repeat('d',64),
    now()-interval '60 hours',now()-interval '12 hours'),
    (foreign_id,other,other_owner,'foreign@example.test','viewer',repeat('e',64),
     now()-interval '60 hours',now()-interval '12 hours');
  insert into public.workspace_team_invitations(brand_id,inviter_user_id,email,role,token_hash,created_at,expires_at)
  select workspace,owner_id,'old-'||n||'@example.test','agent',lpad(n::text,64,'f'),
    now()-interval '72 hours',now()-interval '24 hours'
  from generate_series(1,55) as n;

  set local role service_role;
  original := public.reserve_workspace_team_invitation(workspace,owner_id,'recipient@example.test','viewer',repeat('a',64));
  replacement := public.replace_workspace_team_invitation(workspace,owner_id,original,repeat('b',64));
  revoked := public.reserve_workspace_team_invitation(workspace,owner_id,'revoked@example.test','agent',repeat('c',64));
  if original is null or replacement is null or original = replacement or revoked is null
    or not public.revoke_workspace_team_invitation(workspace,owner_id,revoked)
    or not public.revoke_workspace_team_invitation(workspace,owner_id,revoked)
    or public.accept_workspace_team_invitation(repeat('b',64),recipient,array['recipient@example.test']) is distinct from workspace
  then raise exception 'Could not set up invitation lifecycle cases'; end if;

  payload := public.list_workspace_team_invitation_history(owner_id,workspace,null);
  if jsonb_array_length(payload) is distinct from 51
    or payload::text ~ 'email|token|ciphertext|example.test'
    or not payload @> jsonb_build_array(
      jsonb_build_object('id',original,'state','replaced','replacedById',replacement,'revokedBy',owner_id),
      jsonb_build_object('id',replacement,'state','accepted','inviterId',owner_id,'acceptedBy',recipient),
      jsonb_build_object('id',expired_id,'state','expired','inviterId',owner_id),
      jsonb_build_object('id',revoked,'state','revoked','revokedBy',owner_id)
    )
  then raise exception 'History omitted a lifecycle stage or leaked a private field'; end if;

  anchor := (payload->49->>'id')::uuid;
  older := public.list_workspace_team_invitation_history(owner_id,workspace,anchor);
  if jsonb_array_length(older) is distinct from 9
    or older->0->>'id' is distinct from payload->50->>'id'
    or older @> jsonb_build_array(jsonb_build_object('id',anchor))
    or public.list_workspace_team_invitation_history(recipient,workspace,null) is not null
    or public.list_workspace_team_invitation_history(other_owner,workspace,null) is not null
    or public.list_workspace_team_invitation_history(owner_id,workspace,foreign_id) is not null
  then raise exception 'History cursor or current workspace ownership enforcement failed'; end if;

  reset role;
  if has_function_privilege('anon','public.list_workspace_team_invitation_history(text,text,uuid)','execute')
    or has_function_privilege('authenticated','public.list_workspace_team_invitation_history(text,text,uuid)','execute')
  then raise exception 'Direct customer role could invoke the invitation history RPC'; end if;
end $$;
