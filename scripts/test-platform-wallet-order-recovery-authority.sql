do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  brand text := 'qa-wallet-recovery-' || suffix;
  operator text := brand || '-owner';
  recharge uuid := gen_random_uuid();
  refunded_recharge uuid := gen_random_uuid();
  provider_order text := 'order_' || suffix;
  refund_order text := provider_order || 'refund';
  provider_payment text := 'pay_' || suffix;
  refund_payment text := provider_payment || 'refund';
  signature text;
begin
  foreach signature in array array[
    'public.attach_verified_wallet_order_as_platform_owner(uuid,text,bigint,text,text,text)',
    'public.post_verified_wallet_recharge_as_platform_owner(uuid,text,text,text,bigint,text,text)',
    'public.close_uncredited_wallet_recharge_refund_as_platform_owner(uuid,text,text,text,text,bigint,text[],bigint[],text)',
    'public.mark_wallet_recharge_recovery_review_as_platform_owner(uuid,text,text,text,text)'
  ] loop
    if has_function_privilege('anon',signature,'execute')
      or has_function_privilege('authenticated',signature,'execute')
      or not has_function_privilege('service_role',signature,'execute')
    then raise exception 'Recovery RPC has incorrect grants'; end if;
  end loop;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values (brand,'Order recovery authority QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values (operator,'cofounder_admin','active','qa-fixture','rollback fixture',clock_timestamp());
  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,status)
    values (recharge,brand,brand || '-payer',10000,1800,11800,'intent');

  set local role service_role;
  if public.attach_verified_wallet_order_as_platform_owner(
        recharge,provider_order,11800,'INR',operator,'paid'
      ) is distinct from 'platform_owner_required'
  then raise exception 'A Co-founder attached a wallet order'; end if;
  reset role;
  if exists (select from public.ai_wallet_order_recovery_audit where recharge_id=recharge)
    or (select status from public.ai_wallet_recharges where id=recharge) is distinct from 'intent'
  then raise exception 'Denied attachment changed the recharge or audit'; end if;

  update public.platform_team_members set role='platform_owner' where user_id=operator;
  set local role service_role;
  if public.attach_verified_wallet_order_as_platform_owner(
        recharge,provider_order,11800,'INR',operator,'paid'
      ) is distinct from 'attached'
  then raise exception 'Authorized order attachment failed'; end if;
  if public.attach_verified_wallet_order_as_platform_owner(
        recharge,provider_order,11800,'INR',operator,'paid'
      ) is distinct from 'already_attached'
  then raise exception 'Exact reattachment was not idempotent'; end if;
  reset role;

  update public.platform_team_members set status='suspended' where user_id=operator;
  set local role service_role;
  if public.post_verified_wallet_recharge_as_platform_owner(
        recharge,brand,provider_order,provider_payment,11800,'INR',operator
      ) is distinct from 'platform_owner_required'
    or public.close_uncredited_wallet_recharge_refund_as_platform_owner(
        recharge,brand,provider_order,provider_payment,'INR',11800,null,null,operator
      ) is distinct from 'platform_owner_required'
    or public.mark_wallet_recharge_recovery_review_as_platform_owner(
        recharge,brand,'order_created','provider_order_mismatch',operator
      ) is distinct from 'platform_owner_required'
  then raise exception 'Revoked owner retained recovery write access'; end if;
  reset role;
  if exists (select from public.ai_wallet_recharges where id=recharge and (status<>'order_created' or review_required))
    or exists (select from public.ai_credit_ledger where brand_id=brand)
    or (select count(*) from public.ai_wallet_order_recovery_audit where recharge_id=recharge and operator_user_id=operator) <> 1
  then raise exception 'Denied settlement altered the recharge, ledger or prior audit'; end if;

  update public.platform_team_members set status='active' where user_id=operator;
  set local role service_role;
  if public.post_verified_wallet_recharge_as_platform_owner(
        recharge,brand,provider_order,provider_payment,11800,'INR',operator
      ) is distinct from 'posted'
  then raise exception 'Authorized settlement failed'; end if;
  if public.post_verified_wallet_recharge_as_platform_owner(
        recharge,brand,provider_order,provider_payment,11800,'INR',operator
      ) is distinct from 'already_posted'
  then raise exception 'Authorized settlement replay was not idempotent'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
    or (select count(*) from public.ai_credit_ledger where brand_id=brand) <> 1
  then raise exception 'Settlement did not credit exactly one deposit'; end if;

  insert into public.ai_wallet_recharges(id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,provider_order_id,status)
    values (refunded_recharge,brand,brand || '-payer',10000,1800,11800,refund_order,'order_created');
  set local role service_role;
  if public.mark_wallet_recharge_recovery_review_as_platform_owner(
        refunded_recharge,brand,'order_created','captured_payment_mismatch_or_refund',operator
      ) is distinct from 'review_required'
    or public.close_uncredited_wallet_recharge_refund_as_platform_owner(
        refunded_recharge,brand,refund_order,refund_payment,'INR',11800,null,null,operator
      ) is distinct from 'incomplete_processed_refunds'
  then raise exception 'Authorized provider review did not place a hold'; end if;
  reset role;

  update public.platform_team_members set status='suspended' where user_id=operator;
  set local role service_role;
  if public.close_uncredited_wallet_recharge_refund_as_platform_owner(
        refunded_recharge,brand,refund_order,refund_payment,'INR',11800,
        array['rfnd_' || suffix],array[11800::bigint],operator
      ) is distinct from 'platform_owner_required'
  then raise exception 'Revoked owner reconciled later refund evidence'; end if;
  reset role;
  if not exists (select from public.ai_wallet_recharges
    where id=refunded_recharge and status='order_created' and review_required)
    or exists (select from public.ai_wallet_refund_events where recharge_id=refunded_recharge)
  then raise exception 'Denied reconciliation altered the verified hold'; end if;

  set local role service_role;
  if public.close_uncredited_wallet_recharge_refund(
        refunded_recharge,brand,refund_order,refund_payment,'INR',11800,
        array['rfnd_' || suffix],array[11800::bigint]
      ) is distinct from 'closed'
  then raise exception 'Independent verified settlement failed after revocation'; end if;
  reset role;
  if (select available_subpaise from public.ai_credit_accounts where brand_id=brand) is distinct from 100000000::bigint
  then raise exception 'Closing an uncredited refund changed the available balance'; end if;
end $$;
