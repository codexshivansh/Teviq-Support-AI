do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-topup-refund-authority-' || suffix;
  workspace_owner text := brand || '-payer';
  operator text := brand || '-operator';
  subscription uuid := gen_random_uuid();
  cycle uuid := gen_random_uuid();
  consent uuid := gen_random_uuid();
  debit uuid := gen_random_uuid();
  provider_order text := 'order_' || suffix;
  provider_payment text := 'pay_' || suffix;
  first_refund text := 'rfnd_a' || suffix;
  last_refund text := 'rfnd_b' || suffix;
  boundary timestamptz := date_trunc('second',now());
  signature text;
begin
  foreach signature in array array[
    'public.reverse_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text)',
    'public.recover_posted_wallet_auto_topup_refund_as_platform_owner(uuid,text,text,text,text,bigint,text,text[],bigint[])'
  ] loop
    if has_function_privilege('anon',signature,'execute')
      or has_function_privilege('authenticated',signature,'execute')
      or not has_function_privilege('service_role',signature,'execute')
    then raise exception 'Refund authority RPC has incorrect grants'; end if;
  end loop;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Auto Top-up refund authority QA','fashion','English',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
    values (brand,workspace_owner,'qa-fixture');
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values (operator,'cofounder_admin','active','qa-fixture','rollback fixture',clock_timestamp());
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,amount_paise,
    currency,features,max_calls_per_day,max_tokens_per_day,consent_version,provider_start_at,
    provider_subscription_id,provider_status,last_checked_at)
    values (subscription,brand,workspace_owner,'starter-test-v1','plan_Starter',99900,
      'INR','["widget"]',30,30000,'fixture',boundary,'sub_' || suffix,'cancelled',boundary);
  insert into public.ai_usage_cycles(id,brand_id,subscription_id,period_start,period_end,included_allowance)
    values (cycle,brand,subscription,boundary,boundary + interval '1 day',100000);
  insert into public.ai_wallet_auto_topup_consents(id,subscription_id,brand_id,owner_user_id,currency,
    threshold_paise,net_paise,tax_policy_version,tax_basis_points,cycle_cap_paise,consent_version,disabled_at,disabled_by)
    values (consent,subscription,brand,brand || '-payer','INR',10000,10000,'fixture',1800,11800,
      'wallet-auto-topup-v1',boundary,brand || '-payer');
  insert into public.ai_wallet_auto_topup_reservations(id,brand_id,consent_id,cycle_id,currency,net_paise,tax_paise,
    reserved_at,provider_order_id,provider_order_bound_at,dispatch_claimed_at,completed_at,provider_payment_id)
    values (debit,brand,consent,cycle,'INR',10000,1800,boundary,provider_order,boundary,boundary,boundary,provider_payment);
  if public.post_wallet_credit(gen_random_uuid(),brand,'auto-topup:' || debit,100000000) is distinct from 'posted'
  then raise exception 'Synthetic original deposit failed'; end if;

  set local role service_role;
  if public.recover_posted_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator,array[first_refund,last_refund],array[100::bigint,11700::bigint]
      ) is distinct from 'platform_owner_required'
  then raise exception 'A Co-founder recovered a Platform Owner refund'; end if;
  reset role;
  if exists (select from public.ai_wallet_auto_topup_adjustments where reservation_id=debit)
    or exists (select from public.ai_wallet_auto_topup_reservations where id=debit and financial_review_at is not null)
  then raise exception 'Denied recovery changed verified refund history'; end if;

  -- Synthetic signed-provider evidence is recorded independently of an operator's current role.
  if public.record_verified_wallet_auto_topup_adjustment(
    debit,brand,provider_order,provider_payment,11800,'INR',first_refund,'refund',100,100,null,null,null
  ) is distinct from 'recorded' then raise exception 'Synthetic provider adjustment failed'; end if;
  if public.workspace_transfer_billing_blockers(brand,workspace_owner)
    is distinct from array['auto_topup_unresolved']::text[]
  then raise exception 'Unreconciled refund did not block workspace transfer'; end if;
  update public.platform_team_members set role='platform_owner',status='suspended' where user_id=operator;
  set local role service_role;
  if public.reverse_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'platform_owner_required'
    or public.recover_posted_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator,array[first_refund,last_refund],array[100::bigint,11700::bigint]
      ) is distinct from 'platform_owner_required'
  then raise exception 'Revoked Platform Owner retained refund write access'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
    or exists (select from public.ai_wallet_auto_topup_refund_reversals where reservation_id=debit)
    or (select count(*) from public.ai_wallet_auto_topup_adjustments where reservation_id=debit) <> 1
  then raise exception 'Revoked authority altered prior evidence or wallet credit'; end if;

  update public.platform_team_members set status='active' where user_id=operator;
  set local role service_role;
  if public.reverse_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'incomplete_processed_refunds'
  then raise exception 'A partial provider refund authorized full reversal'; end if;
  if public.recover_posted_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator,array[first_refund,last_refund],array[100::bigint,11700::bigint]
      ) is distinct from 'reversed'
  then raise exception 'Authorized recovery failed'; end if;
  if public.reverse_wallet_auto_topup_refund_as_platform_owner(
        debit,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'already_reversed'
  then raise exception 'Authorized reversal replay was not idempotent'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 0::bigint
    or (select count(*) from public.ai_credit_ledger where brand_id=brand and entry_type='refund') <> 1
    or (select operator_user_id from public.ai_wallet_auto_topup_refund_reversals where reservation_id=debit)
      is distinct from operator
    or (select count(*) from public.ai_wallet_auto_topup_adjustments where reservation_id=debit and kind='refund') <> 2
  then raise exception 'Recovery did not reverse exactly the verified principal with actor attribution'; end if;
  if public.workspace_transfer_billing_blockers(brand,workspace_owner) is distinct from '{}'::text[]
  then raise exception 'A fully reconciled refund blocked workspace transfer'; end if;
  if public.workspace_transfer_billing_blockers(brand,operator) is not null
  then raise exception 'Non-owner read the workspace transfer blockers'; end if;

  if public.record_verified_wallet_auto_topup_adjustment(
    debit,brand,provider_order,provider_payment,11800,'INR','disp_' || suffix,
    'dispute',11800,null,'open','chargeback',0
  ) is distinct from 'recorded' then raise exception 'Synthetic dispute observation failed'; end if;
  if public.workspace_transfer_billing_blockers(brand,workspace_owner)
    is distinct from array['auto_topup_unresolved']::text[]
  then raise exception 'A new dispute after refund reconciliation did not block workspace transfer'; end if;
end $$;
