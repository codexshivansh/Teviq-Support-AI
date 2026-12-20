do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  workspace text := 'qa-wallet-refund-audit-'||tag;
  owner_id text := 'user_QaRefundAuditOwner'||tag;
  delegate_id text := 'user_QaRefundAuditCofounder'||tag;
  scope_id uuid := gen_random_uuid();
  permission_id uuid := gen_random_uuid();
  recharge_id uuid := gen_random_uuid();
  role_audit_id uuid := gen_random_uuid();
  revoke_event_id uuid;
  occurred timestamptz := '2098-01-01T00:00:00.123456Z';
  expected_ids uuid[];
  first jsonb;
  second jsonb;
  returned_ids uuid[];
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(workspace,'Scoped refund audit QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values(owner_id,'platform_owner','active',owner_id,tag,now()),
      (delegate_id,'cofounder_admin','active',owner_id,tag,now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values(scope_id,delegate_id,workspace,owner_id,tag,now(),now()+interval '1 hour');
  insert into public.platform_wallet_refund_delegations(id,scope_id,granted_by,granted_at,revoked_by,revoked_at,revoked_reason)
    values(permission_id,scope_id,owner_id,occurred,owner_id,occurred,'owner_revoked')
    returning revocation_audit_id into revoke_event_id;
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,
    provider_payment_id,status,paid_at)
    values(recharge_id,workspace,workspace||'-payer',10000,1800,11800,'order_'||tag,'pay_'||tag,'paid',now());
  insert into public.platform_wallet_refund_activity(delegation_id,actor_user_id,recharge_id,action,occurred_at)
    select permission_id,delegate_id,recharge_id,'evidence_read',occurred from generate_series(1,51);
  insert into public.platform_team_workspace_access_audit(id,actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
    values(role_audit_id,owner_id,'platform_owner',workspace,scope_id,'workspace.scope.granted',occurred);

  select array_agg(event_id order by event_id desc) into expected_ids from (
    select id as event_id from public.platform_wallet_refund_activity where delegation_id=permission_id
    union all select permission_id
    union all select revoke_event_id
    union all select role_audit_id
  ) entries;

  set local role service_role;
  first:=public.list_platform_team_audit(owner_id,null,null);
  second:=public.list_platform_team_audit(owner_id,(first->49->>'occurredAt')::timestamptz,(first->49->>'eventId')::uuid);
  if public.list_platform_team_audit(delegate_id,null,null) is not null
    or public.list_platform_team_audit(owner_id,occurred,null) is not null
    or public.list_platform_team_audit(owner_id,null,permission_id) is not null
  then raise exception 'Refund audit exposed another role or accepted a partial cursor'; end if;
  reset role;
  if jsonb_array_length(first)<>50 then raise exception 'Refund audit did not bound its page'; end if;
  select array_agg((entry->>'eventId')::uuid order by position) into returned_ids
    from jsonb_array_elements(first||second) with ordinality items(entry,position)
    where (entry->>'occurredAt')::timestamptz=occurred;
  if returned_ids is distinct from expected_ids then raise exception 'Refund audit keyset lost or repeated a tied event'; end if;
  if not (first||second) @> jsonb_build_array(
    jsonb_build_object('eventId',permission_id,'action','workspace.wallet_refund_permission.granted',
      'actorId',owner_id,'brandId',workspace,'scopeId',scope_id,'memberId',delegate_id),
    jsonb_build_object('eventId',revoke_event_id,'action','workspace.wallet_refund_permission.revoked',
      'actorId',owner_id,'brandId',workspace,'scopeId',scope_id,'memberId',delegate_id),
    jsonb_build_object('action','workspace.wallet_refund.evidence_read','actorId',delegate_id,
      'brandId',workspace,'scopeId',scope_id,'delegationId',permission_id,'rechargeId',recharge_id),
    jsonb_build_object('eventId',role_audit_id,'action','workspace.scope.granted')
  ) or (first||second)::text like '%pay_'||tag||'%' or (first||second)::text like '%order_'||tag||'%'
  then raise exception 'Refund audit lost attribution, legacy coverage or provider privacy'; end if;

  update public.platform_team_members set status='suspended' where user_id=owner_id;
  if public.list_platform_team_audit(owner_id,null,null) is not null
    or has_function_privilege('authenticated','public.list_platform_team_audit(text,timestamptz,uuid)','execute')
  then raise exception 'Refund audit remains accessible without current Owner authority'; end if;
end $$;
