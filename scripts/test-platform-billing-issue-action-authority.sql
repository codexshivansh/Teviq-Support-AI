do $$
declare
  fixture text := 'qa-billing-action-' || gen_random_uuid();
  operator_id text := fixture || '-owner';
  target uuid := gen_random_uuid();
  action_row public.billing_issue_actions;
  signature constant text := 'public.record_billing_issue_action_as_platform_owner(uuid,text,text,text,text,jsonb)';
begin
  if has_function_privilege('anon',signature,'execute')
    or has_function_privilege('authenticated',signature,'execute')
    or not has_function_privilege('service_role',signature,'execute') then
    raise exception 'Billing issue action RPC must be service-only';
  end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (fixture,'Billing issue action fixture','fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
    provider_status,provider_subscription_id,renewal_charge_review_required)
  values (target,fixture,fixture || '-payer','starter-test-v1','plan_Fixture',99900,'INR','["widget"]',
    30,30000,'fixture','cancelled','sub_BillingActionFixture',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (operator_id,'platform_owner','active','qa-fixture','rollback fixture',clock_timestamp());

  set local role service_role;
  action_row := public.record_billing_issue_action_as_platform_owner(target,'sub_BillingActionFixture',
    'manual_payment_review','provider_checked',operator_id,
    jsonb_build_object('subscriptionId','sub_BillingActionFixture','status','cancelled','checkedAt',clock_timestamp()));
  if action_row.operator_user_id is distinct from operator_id or action_row.provider_evidence->>'status' is distinct from 'cancelled'
  then raise exception 'Current Platform Owner audit attribution is missing'; end if;
  begin
    perform public.record_billing_issue_action_as_platform_owner(target,'sub_ChangedFixture',
      'manual_payment_review','escalated',operator_id,null);
    raise exception 'An action accepted a mismatched mandate';
  exception when raise_exception then
    if sqlerrm <> 'billing_issue_changed' then raise; end if;
  end;
  reset role;

  update public.platform_team_members set role = 'cofounder_admin' where user_id = operator_id;
  set local role service_role;
  begin
    perform public.record_billing_issue_action_as_platform_owner(target,'sub_BillingActionFixture',
      'manual_payment_review','escalated',operator_id,null);
    raise exception 'A former Platform Owner wrote an audit action';
  exception when insufficient_privilege then
    if sqlerrm <> 'platform_owner_required' then raise; end if;
  end;
  if (select count(*) from public.billing_issue_actions where subscription_id = target) <> 1
    or not exists (select from public.billing_subscriptions where id = target and renewal_charge_review_required)
    or exists (select from public.billing_subscription_payments where subscription_id = target)
  then raise exception 'Denied actions or provider inspection changed protected audit or payment data'; end if;
  reset role;
end $$;
