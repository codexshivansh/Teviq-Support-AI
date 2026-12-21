do $fixture$
declare
  tag text := replace(gen_random_uuid()::text,'-','');
  workspace text := 'qa-platform-credit-'||tag;
  other_workspace text := workspace||'-other';
  owner text := 'user_CreditWalletOwner'||tag;
  actor text := 'user_CreditPlatformOwner'||tag;
  staff text := 'user_CreditStaff'||tag;
  subscription uuid := gen_random_uuid();
  anchor timestamptz := date_trunc('second',now())-interval '1 day';
  scope uuid := gen_random_uuid();
  order_ids uuid[] := array[gen_random_uuid(),gen_random_uuid(),gen_random_uuid()];
  included_request uuid := gen_random_uuid();
  reallocated_request uuid := gen_random_uuid();
  used_request uuid := gen_random_uuid();
  held_request uuid := gen_random_uuid();
  blocked_request uuid := gen_random_uuid();
  snapshot jsonb;
  expected jsonb := '{"purchasedUnits":"1500000","refundedUnits":"500000","usedUnits":"1451",
    "availableUnits":"496149","reviewUnits":"500000","heldUnits":"2400","purchaseFundingUnderReview":true}';
begin
  if has_function_privilege('anon','public.read_platform_wallet_ledger(text,text)','EXECUTE')
    or has_function_privilege('authenticated','public.read_platform_wallet_ledger(text,text)','EXECUTE')
    or not has_function_privilege('service_role','public.read_platform_wallet_ledger(text,text)','EXECUTE') then
    raise exception 'The scoped ledger must remain executable only by the backend service role';
  end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active) values
    (workspace,'Credit ledger QA','fashion','en',true),
    (other_workspace,'Other credit ledger QA','fashion','en',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
    values(workspace,owner,owner);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
    values(actor,'platform_owner','active','fixture','fixture',now()),
      (staff,'cofounder_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values(scope,actor,workspace,actor,'fixture',now(),now()+interval '1 hour'),
      (gen_random_uuid(),staff,workspace,actor,'fixture',now(),now()+interval '1 hour');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
    access_started_at,provider_start_at,provider_status,credit_trial_units)
    values(subscription,workspace,owner,'credit-subscription-inr-v1','plan_Ledger'||tag,'sub_Ledger'||tag,
      99900,'INR','["widget","whatsapp","instagram"]',30,30000,'trial-autopay-2026-11-21-full-72h',
      anchor-interval '78 hours',anchor,anchor-interval '74 hours',anchor,'active',27000);
  if public.apply_subscription_payment_with_usage_cycle(subscription,'sub_Ledger'||tag,'pay_Ledger'||tag,
    'inv_Ledger'||tag,99900,'INR',anchor,anchor+interval '30 days',anchor) is distinct from 'paid' then
    raise exception 'Credit wallet fixture did not open a verified service cycle';
  end if;
  update public.ai_usage_cycles set included_used=included_allowance where brand_id=workspace and cycle_kind='paid';

  snapshot := public.read_platform_wallet_ledger(actor,workspace);
  if snapshot->'purchasedCredit' is distinct from '{"purchasedUnits":"0","refundedUnits":"0","usedUnits":"0",
    "availableUnits":"0","reviewUnits":"0","heldUnits":"0","purchaseFundingUnderReview":false}'::jsonb then
    raise exception 'A newly active credit plan did not show verified zero purchase activity';
  end if;

  for n in 1..3 loop
    if public.reserve_workspace_owner_credit_recharge(workspace,owner,order_ids[n],9950,1791,11741,500000,
      'credit-recharge-inr-test-v1',1800)->>'outcome' is distinct from 'reserved' then
      raise exception 'An isolated credit purchase could not be reserved';
    end if;
    update public.ai_wallet_recharges set status='order_created',provider_order_id='order_Ledger'||n||tag
      where id=order_ids[n];
    if public.post_verified_wallet_recharge(order_ids[n],workspace,'order_Ledger'||n||tag,
      'pay_Ledger'||n||tag,11741,'INR') is distinct from 'posted' then
      raise exception 'An isolated credit purchase could not be posted';
    end if;
    update public.ai_wallet_recharges set paid_at=now()-(4-n)*interval '1 second' where id=order_ids[n];
  end loop;

  update public.ai_usage_cycles set included_used=included_allowance-1000 where brand_id=workspace and cycle_kind='paid';
  if public.reserve_funded_ai_usage(included_request,workspace,'instagram','openai/gpt-oss-20b',1000,1000000,199000000)
      is distinct from 'allowed'
    or public.reserve_funded_ai_usage(reallocated_request,workspace,'widget','openai/gpt-oss-20b',500,1000000,199000000)
      is distinct from 'allowed'
    or public.settle_funded_ai_usage(reallocated_request,400,100,500) is distinct from 'settled'
    or public.settle_funded_ai_usage(included_request,600,100,700) is distinct from 'settled' then
    raise exception 'The overlapping usage fixture could not reserve and settle';
  end if;
  if (select prepaid_tokens_used from public.ai_wallet_reservations where id=reallocated_request) is distinct from 200 then
    raise exception 'The fixture did not restore 300 purchased units from the overlapping included reservation';
  end if;

  if public.reserve_funded_ai_usage(used_request,workspace,'widget','openai/gpt-oss-20b',2000,1000000,199000000)
      is distinct from 'allowed'
    or public.settle_funded_ai_usage(used_request,1000,251,1251) is distinct from 'settled'
    or public.reserve_funded_ai_usage(held_request,workspace,'whatsapp','openai/gpt-oss-20b',2400,1000000,199000000)
      is distinct from 'allowed' then
    raise exception 'Isolated purchased credit usage fixtures did not fund and settle';
  end if;
  snapshot := public.read_platform_wallet_ledger(actor,workspace);
  if snapshot#>'{purchasedCredit,purchaseFundingUnderReview}' is distinct from 'false'::jsonb then
    raise exception 'Purchases without a review should show no payment review block';
  end if;
  perform public.record_verified_wallet_refund(order_ids[2],'order_Ledger2'||tag,'pay_Ledger2'||tag,
    'rfnd_LedgerPartial'||tag,11741,1000,'INR',1000);
  perform public.record_verified_wallet_refund(order_ids[3],'order_Ledger3'||tag,'pay_Ledger3'||tag,
    'rfnd_LedgerFull'||tag,11741,11741,'INR',11741);
  if public.reverse_verified_full_wallet_recharge_refund(order_ids[3],workspace,
    'order_Ledger3'||tag,'pay_Ledger3'||tag,'INR',11741,actor) is distinct from 'reversed' then
    raise exception 'Isolated credit refund was not reversed';
  end if;
  if public.reserve_funded_ai_usage(blocked_request,workspace,'instagram','openai/gpt-oss-20b',1000,1000000,199000000)
      is distinct from 'insufficient_credit'
    or exists (select from public.ai_wallet_reservations where id=blocked_request) then
    raise exception 'Workspace purchase review must block new prepaid usage despite unreserved credits on other lots';
  end if;

  set local role service_role;
  snapshot := public.read_platform_wallet_ledger(actor,workspace);
  if snapshot->'purchasedCredit' is distinct from expected
    or (snapshot->>'scopeExpiresAt')::timestamptz is distinct from now()+interval '1 hour'
    or snapshot->>'depositsSubpaise' is distinct from '0'
    or public.read_platform_wallet_ledger(staff,workspace) is not null
    or public.read_platform_wallet_ledger(actor,other_workspace) is not null then
    raise exception 'The scoped ledger did not keep purchased units, monetary amounts and access exact';
  end if;
  reset role;

  if public.settle_wallet_usage(held_request,null) is distinct from 'unknown' then
    raise exception 'The fixture did not keep the unresolved request in review';
  end if;
  if (public.read_platform_wallet_ledger(actor,workspace)->'purchasedCredit') is distinct from expected then
    raise exception 'An unknown request must retain its full funded hold';
  end if;

  -- Moving credits from available to held preserves the lot total, but only a
  -- backed, open reservation can account for the increase.
  begin
    update public.ai_purchased_credit_lots set available_units=available_units-1, held_units=held_units+1
      where recharge_id=order_ids[1];
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'An unsupported hold was exposed as reconciled';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;

  begin
    delete from public.ai_purchased_credit_allocations where reservation_id=held_request;
    update public.ai_purchased_credit_lots set available_units=available_units+2400, held_units=0
      where recharge_id=order_ids[1];
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'A reservation lost its allocation without a reconciliation error';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;

  begin
    update public.ai_wallet_reservations set brand_id=other_workspace where id=held_request;
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'An allocation for a different workspace backed the scoped balance';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;

  begin
    update public.ai_purchased_credit_allocations set used_units=1250 where reservation_id=used_request;
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'The settlement allocation disagreed with the ledger movement';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;

  begin
    update public.ai_wallet_reservations set included_tokens_used=1, prepaid_tokens_used=1250 where id=used_request;
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'The request settlement disagreed with its prepaid ledger movements';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;

  -- An overstatement on one lot cannot be hidden by an offset on another lot.
  update public.ai_purchased_credit_lots set available_units=available_units+
    case when recharge_id=order_ids[1] then 1 else -1 end where recharge_id in (order_ids[1],order_ids[2]);
  begin
    perform public.read_platform_wallet_ledger(actor,workspace);
    raise exception 'An inconsistent lot was exposed as reconciled';
  exception when others then
    if sqlerrm<>'inconsistent_purchased_credit_ledger' then raise; end if;
  end;
  update public.platform_team_workspace_scopes set revoked_at=now() where id=scope;
  if public.read_platform_wallet_ledger(actor,workspace) is not null
    or (select count(*) from public.platform_team_workspace_access_audit
      where scope_id=scope and action='workspace.wallet_ledger.read')<>4 then
    raise exception 'Denied or inconsistent reads changed the scope audit';
  end if;
end
$fixture$;
