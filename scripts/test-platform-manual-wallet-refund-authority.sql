do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-refund-authority-' || suffix;
  operator text := brand || '-owner';
  recharge uuid := gen_random_uuid();
  provider_order text := 'order_' || suffix;
  provider_payment text := 'pay_' || suffix;
  provider_refund text := 'rfnd_' || suffix;
  guard_signature text := 'public.lock_platform_owner_for_wallet_refund(text)';
  reverse_signature text := 'public.reverse_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text)';
begin
  if has_function_privilege('service_role',guard_signature,'execute')
    or has_function_privilege('authenticated',reverse_signature,'execute')
    or has_function_privilege('anon',reverse_signature,'execute')
    or not has_function_privilege('service_role',reverse_signature,'execute')
  then raise exception 'The Platform refund write is not service scoped'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Refund authority QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values (operator,'cofounder_admin','active','qa-fixture','rollback fixture',clock_timestamp());
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
    values (recharge,brand,brand || '-payer',10000,1800,11800,provider_order,'order_created');
  perform public.post_verified_wallet_recharge(recharge,brand,provider_order,provider_payment,11800,'INR');

  set local role service_role;
  if public.record_verified_wallet_refund_as_platform_owner(
        recharge,provider_order,provider_payment,provider_refund,11800,11800,'INR',11800,operator
      ) is distinct from 'platform_owner_required'
    or public.recover_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator,null,null
      ) is distinct from 'platform_owner_required'
    or public.reverse_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'platform_owner_required'
  then raise exception 'A Co-founder attempted a Platform Owner wallet write'; end if;
  reset role;
  if exists (select from public.ai_wallet_refund_events where recharge_id=recharge)
    or exists (select from public.ai_wallet_recharges where id=recharge and review_required)
  then raise exception 'An unauthorized operator changed verified evidence or placed a hold'; end if;

  update public.platform_team_members set role='platform_owner' where user_id=operator;
  set local role service_role;
  if public.record_verified_wallet_refund_as_platform_owner(
        recharge,provider_order,provider_payment,provider_refund,11800,11800,'INR',11800,operator
      ) is distinct from 'recorded'
  then raise exception 'The current Platform Owner could not record exact verified evidence'; end if;
  reset role;

  update public.platform_team_members set status='suspended' where user_id=operator;
  set local role service_role;
  if public.reverse_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'platform_owner_required'
    or public.recover_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator,array[provider_refund],array[11800::bigint]
      ) is distinct from 'platform_owner_required'
  then raise exception 'A revoked Platform Owner attempted to reverse a posted wallet refund'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
    or exists (select from public.ai_wallet_recharge_refund_reversals where recharge_id=recharge)
    or (select count(*) from public.ai_wallet_refund_events where recharge_id=recharge) <> 1
  then raise exception 'Revocation changed the balance or legitimate historical evidence'; end if;

  update public.platform_team_members set status='active' where user_id=operator;
  set local role service_role;
  if public.recover_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator,array[provider_refund],array[11800::bigint]
      ) is distinct from 'reversed'
    or public.reverse_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,operator
      ) is distinct from 'already_reversed'
  then raise exception 'Authorized reconciliation and verified replay did not succeed'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 0::bigint
    or (select operator_user_id from public.ai_wallet_recharge_refund_reversals where recharge_id=recharge)
      is distinct from operator
    or (select count(*) from public.ai_credit_ledger where brand_id=brand and entry_type='refund') <> 1
  then raise exception 'Authorized reconciliation did not reverse exactly the original credit and retain its actor'; end if;
end $$;
