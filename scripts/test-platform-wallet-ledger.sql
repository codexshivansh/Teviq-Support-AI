do $$
declare
  brand text := 'qa-platform-wallet-' || gen_random_uuid();
  other_brand text := brand || '-other';
  empty_brand text := brand || '-empty';
  owner_id text := brand || '-owner';
  staff_id text := brand || '-staff';
  scope_id uuid := gen_random_uuid();
  expected jsonb := jsonb_build_object('brandId',brand,'currency','INR',
    'availableSubpaise','9007199254740993','reservedSubpaise','233001',
    'depositsSubpaise','10009007199254740995','usageSubpaise','-260009',
    'refundsSubpaise','-81001','correctionsSubpaise','55006');
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Wallet ledger QA','fashion','English',true),
    (other_brand,'Other wallet ledger QA','fashion','English',true),
    (empty_brand,'Empty wallet ledger QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (staff_id,'cofounder_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (scope_id,owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),owner_id,empty_brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),staff_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  insert into public.ai_credit_accounts(brand_id,available_subpaise,reserved_subpaise)
  values (brand,9007199254740993,233001),(other_brand,63000000,12000000);
  insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference,created_at)
  values
    (gen_random_uuid(),brand,'deposit',9007199254740995,'exact proof',now()-interval '2 days'),
    (gen_random_uuid(),brand,'deposit',5000000000000000000,'first large posting',now()-interval '2 days'),
    (gen_random_uuid(),brand,'deposit',5000000000000000000,'second large posting',now()-interval '1 day'),
    (gen_random_uuid(),brand,'deposit',300000,'old posting',now()-interval '721 hours'),
    (gen_random_uuid(),brand,'deposit',400000,'future posting',now()+interval '1 hour'),
    (gen_random_uuid(),brand,'usage',-260009,'usage',now()-interval '15 days'),
    (gen_random_uuid(),brand,'refund',-81001,'refund',now()-interval '1 day'),
    (gen_random_uuid(),brand,'correction',63006,'credit correction',now()-interval '1 day'),
    (gen_random_uuid(),brand,'correction',-8000,'debit correction',now()-interval '1 day'),
    (gen_random_uuid(),other_brand,'deposit',63000000,'other workspace deposit',now()-interval '1 day');

  set local role service_role;
  if public.read_platform_wallet_ledger(owner_id,brand) is distinct from expected
    or public.read_platform_wallet_ledger(staff_id,brand) is not null
    or public.read_platform_wallet_ledger(owner_id,other_brand) is not null
    or public.read_platform_wallet_ledger(owner_id,empty_brand) is distinct from jsonb_build_object(
      'brandId',empty_brand,'currency','INR','availableSubpaise','0','reservedSubpaise','0',
      'depositsSubpaise','0','usageSubpaise','0','refundsSubpaise','0','correctionsSubpaise','0')
  then raise exception 'Unexpected scoped wallet balance or posted amounts'; end if;
  if not public.list_platform_team_audit(owner_id,null,null) @> jsonb_build_array(jsonb_build_object(
    'action','workspace.wallet_ledger.read','actorId',owner_id,'actorRole','platform_owner',
    'brandId',brand,'scopeId',scope_id))
  then raise exception 'Scoped wallet ledger read was not audited'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where id=scope_id;
  if public.read_platform_wallet_ledger(owner_id,brand) is not null then
    raise exception 'Revoked scope retains wallet access';
  end if;
  update public.brands set is_active=false where id=empty_brand;
  if public.read_platform_wallet_ledger(owner_id,empty_brand) is not null then
    raise exception 'Inactive workspace wallet was accessible';
  end if;
  if (select count(*) from public.platform_team_workspace_access_audit
      where brand_id in (brand,other_brand,empty_brand) and action='workspace.wallet_ledger.read')<>2
    or (select count(*) from public.ai_credit_ledger where brand_id in (brand,other_brand))<>10
  then raise exception 'Denied reads produced audit records or the wallet ledger was modified'; end if;
  if has_function_privilege('anon','public.read_platform_wallet_ledger(text,text)','execute')
    or has_function_privilege('authenticated','public.read_platform_wallet_ledger(text,text)','execute')
    or not has_function_privilege('service_role','public.read_platform_wallet_ledger(text,text)','execute')
  then raise exception 'Wallet ledger function must be service-only'; end if;
end $$;
