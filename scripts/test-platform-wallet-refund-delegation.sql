do $$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-wallet-refund-delegation-'||tag;
  foreign_brand text := brand||'-foreign';
  owner_id text := 'user_QaRefundDelegationOwner'||tag;
  delegate_id text := 'user_QaRefundDelegationCofounder'||tag;
  specialist text := 'user_QaRefundDelegationStaff'||tag;
  scope_one uuid := gen_random_uuid();
  scope_two uuid := gen_random_uuid();
  scope_replacement uuid := gen_random_uuid();
  recharge uuid := gen_random_uuid();
  foreign_recharge uuid := gen_random_uuid();
  disputed_recharge uuid := gen_random_uuid();
  original_order text := 'order_'||tag;
  original_payment text := 'pay_'||tag;
  refund text := 'rfnd_'||tag;
  when_granted timestamptz := statement_timestamp();
  first_delegation uuid;
  second_delegation uuid;
  third_delegation uuid;
  target jsonb;
  state text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Scoped refund QA','fashion','English',true),(foreign_brand,'Foreign refund QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values(owner_id,'platform_owner','active',owner_id,tag,when_granted),
      (delegate_id,'cofounder_admin','active',owner_id,tag,when_granted),
      (specialist,'technical_admin','active',owner_id,tag,when_granted);
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values(scope_one,delegate_id,brand,owner_id,tag,when_granted,when_granted+interval '1 hour'),
      (scope_two,specialist,brand,owner_id,tag,when_granted,when_granted+interval '1 hour');
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
    values(recharge,brand,brand||'-payer',10000,1800,11800,original_order,'order_created'),
      (foreign_recharge,foreign_brand,brand||'-foreign-payer',10000,1800,11800,original_order||'f','order_created');
  perform public.post_verified_wallet_recharge(recharge,brand,original_order,original_payment,11800,'INR');
  perform public.post_verified_wallet_recharge(foreign_recharge,foreign_brand,original_order||'f',original_payment||'f',11800,'INR');
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
    values(disputed_recharge,brand,brand||'-dispute-payer',10000,1800,11800,original_order||'d','order_created');
  perform public.post_verified_wallet_recharge(disputed_recharge,brand,original_order||'d',original_payment||'d',11800,'INR');

  set local role service_role;
  if public.read_scoped_wallet_refund_target(delegate_id,brand,recharge::text,null) is not null
    or public.set_platform_wallet_refund_delegation(delegate_id,scope_one,brand,true)
    or public.set_platform_wallet_refund_delegation(owner_id,scope_two,brand,true)
    or public.set_platform_wallet_refund_delegation(owner_id,scope_one,foreign_brand,true)
    or public.recover_scoped_wallet_recharge_refund(delegate_id,brand,null,recharge,original_order,original_payment,'INR',
      11800,array[refund],array[11800::bigint]) is distinct from 'wallet_refund_permission_required'
  then raise exception 'Implicit, cross-scope or self-granted refund authority'; end if;
  if not public.set_platform_wallet_refund_delegation(owner_id,scope_one,brand,true)
  then raise exception 'Owner could not approve exact scope'; end if;

  target:=public.read_scoped_wallet_refund_target(delegate_id,brand,original_payment,null);
  first_delegation:=(target->>'delegationId')::uuid;
  if first_delegation is null or target->>'rechargeId' is distinct from recharge::text
    or target->>'totalPaise' is distinct from '11800'
    or public.read_scoped_wallet_refund_target(delegate_id,brand,foreign_recharge::text,null)
      is distinct from '{"status":"not_found"}'::jsonb
    or public.read_scoped_wallet_refund_target(delegate_id,foreign_brand,foreign_recharge::text,first_delegation) is not null
    or public.read_scoped_wallet_refund_target(specialist,brand,recharge::text,first_delegation) is not null
  then raise exception 'Exact-refund target authority or privacy failed'; end if;
  if not public.set_platform_wallet_refund_delegation(owner_id,scope_one,brand,true)
    or public.read_platform_wallet_refund_delegation(owner_id,scope_one,brand)->>'delegationId' is distinct from first_delegation::text
  then raise exception 'Owner approval replay made a new permission'; end if;

  state:=public.recover_scoped_wallet_recharge_refund(delegate_id,brand,first_delegation,recharge,
    original_order,original_payment,'INR',11800,null,null);
  if state is distinct from 'incomplete_processed_refunds' then raise exception 'Existing wallet hold could not be established'; end if;
  if not public.set_platform_wallet_refund_delegation(owner_id,scope_one,brand,false)
    or public.recover_scoped_wallet_recharge_refund(delegate_id,brand,first_delegation,recharge,
      original_order,original_payment,'INR',11800,array[refund],array[11800::bigint])
      is distinct from 'wallet_refund_permission_required'
  then raise exception 'Permission revocation did not stop a verified refund write'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 200000000::bigint
    or not exists(select from public.ai_wallet_recharges where id=recharge and review_required)
    or exists(select from public.ai_wallet_refund_events where recharge_id=recharge)
  then raise exception 'A revoked reconciliation changed money or erased the existing financial hold'; end if;

  set local role service_role;
  if not public.set_platform_wallet_refund_delegation(owner_id,scope_one,brand,true) then raise exception 'Regrant failed'; end if;
  second_delegation:=(public.read_scoped_wallet_refund_target(delegate_id,brand,null,null)->>'delegationId')::uuid;
  if second_delegation is null or second_delegation=first_delegation
    or public.recover_scoped_wallet_recharge_refund(delegate_id,brand,first_delegation,recharge,
      original_order,original_payment,'INR',11800,array[refund],array[11800::bigint])
      is distinct from 'wallet_refund_permission_required'
  then raise exception 'New grant revived earlier in-flight authority'; end if;
  reset role;

  insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
    values(delegate_id,brand,'subscription_finance');
  set local role service_role;
  if public.read_scoped_wallet_refund_target(delegate_id,brand,recharge::text,second_delegation) is not null
    or public.recover_scoped_wallet_recharge_refund(delegate_id,brand,second_delegation,recharge,
      original_order,original_payment,'INR',11800,array[refund],array[11800::bigint])
      is distinct from 'wallet_refund_permission_required'
  then raise exception 'Finance restriction did not fence scoped settlement'; end if;
  reset role;
  delete from public.platform_workspace_read_restrictions
    where user_id=delegate_id and brand_id=brand and permission='subscription_finance';

  set local role service_role;
  state:=public.recover_scoped_wallet_recharge_refund(delegate_id,brand,second_delegation,recharge,
    original_order,original_payment,'INR',11800,array[refund||'p',refund],array[800::bigint,11000::bigint]);
  if state is distinct from 'reversed'
    or public.recover_scoped_wallet_recharge_refund(delegate_id,brand,second_delegation,recharge,original_order,
      original_payment,'INR',11800,array[refund||'p',refund],array[800::bigint,11000::bigint]) is distinct from 'already_reversed'
  then raise exception 'Verified complete refund or deduplicated replay failed'; end if;
  reset role;

  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
    or (select available_subpaise from public.ai_credit_accounts where brand_id=foreign_brand) is distinct from 100000000::bigint
    or (select count(*) from public.ai_credit_ledger where brand_id=brand and entry_type='refund')<>1
    or (select operator_user_id from public.ai_wallet_recharge_refund_reversals where recharge_id=recharge) is distinct from delegate_id
    or (select count(*) from public.platform_wallet_refund_activity where recharge_id=recharge and
      action='credit_reversed' and delegation_id=second_delegation and actor_user_id=delegate_id)<>1
    or not exists(select from public.platform_wallet_refund_activity where recharge_id=recharge and
      action='review_held' and delegation_id=first_delegation and actor_user_id=delegate_id)
  then raise exception 'Wrong tenant, amount, or audit attribution after refund'; end if;

  perform public.record_verified_wallet_recharge_dispute(disputed_recharge,original_order||'d',original_payment||'d',
    'disp_'||tag,11800,11800,'INR','open','chargeback',null);
  set local role service_role;
  state:=public.recover_scoped_wallet_recharge_refund(delegate_id,brand,second_delegation,disputed_recharge,
    original_order||'d',original_payment||'d','INR',11800,array[refund||'d'],array[11800::bigint]);
  if state is distinct from 'dispute_requires_review' then raise exception 'Delegation bypassed dispute rules'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
    or not exists(select from public.platform_wallet_refund_activity where recharge_id=disputed_recharge
      and action='evidence_recorded' and delegation_id=second_delegation)
  then raise exception 'An unresolved dispute altered balance or lost evidence audit'; end if;

  update public.platform_team_members set status='suspended' where user_id=delegate_id;
  update public.platform_team_members set status='active' where user_id=delegate_id;
  set local role service_role;
  if public.read_scoped_wallet_refund_target(delegate_id,brand,null,null) is not null
    or not public.set_platform_wallet_refund_delegation(owner_id,scope_one,brand,true)
  then raise exception 'Suspension did not retire the delegation'; end if;
  third_delegation:=(public.read_scoped_wallet_refund_target(delegate_id,brand,null,null)->>'delegationId')::uuid;
  reset role;
  if third_delegation is null or third_delegation=second_delegation then raise exception 'Reactivation reused an obsolete delegation'; end if;
  update public.platform_team_workspace_scopes set revoked_at=clock_timestamp() where id=scope_one;
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values(scope_replacement,delegate_id,brand,owner_id,tag,when_granted,when_granted+interval '2 hours');
  set local role service_role;
  if public.read_scoped_wallet_refund_target(delegate_id,brand,null,null) is not null
  then raise exception 'A replacement scope inherited refund permission'; end if;
  reset role;

  set local role service_role;
  target:=public.list_platform_team_audit(owner_id,null,null);
  reset role;
  if not target @> jsonb_build_array(
    jsonb_build_object('action','workspace.wallet_refund_permission.retired','actorId',null,'memberId',delegate_id,
      'delegationId',second_delegation),
    jsonb_build_object('action','workspace.wallet_refund.review_held','actorId',delegate_id,
      'rechargeId',recharge,'delegationId',first_delegation),
    jsonb_build_object('action','workspace.wallet_refund.evidence_recorded','actorId',delegate_id,
      'rechargeId',recharge,'delegationId',second_delegation),
    jsonb_build_object('action','workspace.wallet_refund.credit_reversed','actorId',delegate_id,
      'rechargeId',recharge,'delegationId',second_delegation)
  ) or (select count(*) from jsonb_array_elements(target) event
    where event->>'action'='workspace.wallet_refund.credit_reversed' and event->>'rechargeId'=recharge::text)<>1
  then raise exception 'Lifecycle audit lost the actual wallet actions or introduced duplicate reversals'; end if;

  if has_table_privilege('authenticated','public.platform_wallet_refund_delegations','select')
    or has_table_privilege('service_role','public.platform_wallet_refund_activity','insert')
    or has_function_privilege('authenticated','public.read_scoped_wallet_refund_target(text,text,text,uuid)','execute')
    or has_function_privilege('service_role','public.lock_platform_wallet_refund_delegate(text,text,uuid)','execute')
  then raise exception 'Refund delegation authority or audit is exposed directly'; end if;
end $$;
