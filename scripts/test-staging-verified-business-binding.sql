insert into public.brands(id,brand_name,brand_category,support_language,is_active) values
  ('teviq-billing-qa-a9c5e7310001','Binding QA','fashion','en',true),
  ('teviq-billing-qa-a9c5e7310002','Binding QA Conflict','fashion','en',true),
  ('teviq-billing-qa-a9c5e7310003','Binding QA History','fashion','en',true);
insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values
  ('user_BindingQAOwner','teviq-billing-qa-a9c5e7310001','user_BindingQAOwner'),
  ('user_BindingQAOther','teviq-billing-qa-a9c5e7310002','user_BindingQAOther'),
  ('user_BindingQAHistory','teviq-billing-qa-a9c5e7310003','user_BindingQAHistory');
insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at) values
  ('user_BindingQAOperator','platform_owner','active','fixture','binding-operator-fixture',now()),
  ('user_BindingQASuspended','platform_owner','suspended','fixture','binding-suspended-fixture',now());
insert into public.billing_orders(id,brand_id,owner_user_id,provider_order_id,plan_version,amount_paise,
  currency,duration_days,max_calls_per_day,max_tokens_per_day,features,status)
  values('03f9027f-028d-444d-ae03-98e29d4ace56','teviq-billing-qa-a9c5e7310003','user_BindingQAHistory',
    'order_BindingQAHistory','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled');

do $fixture$
declare
  first_brand constant text := 'teviq-billing-qa-a9c5e7310001';
  second_brand constant text := 'teviq-billing-qa-a9c5e7310002';
  business constant uuid := 'a6eb8c39-9249-4f0e-82cd-aed25d78f180';
  foreign_business constant uuid := 'fdf45db6-9123-4cc2-a811-a8483493a7a6';
  previous_trial constant uuid := '31c06ef5-55bf-4dc4-b6f0-291feb8f2495';
  operator constant text := 'user_BindingQAOperator';
  permission_role text;
begin
  foreach permission_role in array array['anon','authenticated','service_role'] loop
    if has_function_privilege(permission_role,
      'teviq_billing_private.bind_staging_verified_business(text,uuid,text,text,text)','execute')
      or has_table_privilege(permission_role,'teviq_billing_private.staging_verified_business_bindings','select') then
      raise exception 'Business binding is exposed beyond the database operator';
    end if;
  end loop;
  if teviq_billing_private.bind_staging_verified_business('teviq',business,'user_BindingQAOwner',operator,'fixture') <> 'invalid_input'
    or teviq_billing_private.bind_staging_verified_business(first_brand,business,'user_BindingQAOwner',
      'user_BindingQASuspended','fixture') <> 'operator_unavailable'
    or teviq_billing_private.bind_staging_verified_business(first_brand,business,'user_BindingQAOther',operator,'fixture') <> 'workspace_unavailable'
    or teviq_billing_private.bind_staging_verified_business('teviq-billing-qa-a9c5e7310003',business,
      'user_BindingQAHistory',operator,'fixture') <> 'billing_history_requires_review' then
    raise exception 'An ineligible business binding was accepted';
  end if;
  if exists(select from public.billing_verified_businesses where id=business) then
    raise exception 'A rejected binding created a business identity';
  end if;

  if teviq_billing_private.bind_staging_verified_business(first_brand,business,'user_BindingQAOwner',operator,'fixture-qa-first') <> 'bound' then
    raise exception 'The approved workspace could not be bound';
  end if;
  if teviq_billing_private.bind_staging_verified_business(first_brand,business,'user_BindingQAOwner',operator,'fixture-qa-first') <> 'already_bound'
    or teviq_billing_private.bind_staging_verified_business(first_brand,foreign_business,'user_BindingQAOwner',operator,'fixture-qa-first')
      <> 'workspace_binding_conflict'
    or public.customer_credit_trial_status(first_brand,'user_BindingQAOwner') <> 'available' then
    raise exception 'The verified binding did not restore eligibility or replay exactly';
  end if;
  if teviq_billing_private.bind_staging_verified_business(second_brand,foreign_business,'user_BindingQAOther',operator,
      'fixture-qa-first') <> 'approval_conflict' then
    raise exception 'An approval reference was reused for a different workspace';
  end if;
  if exists(select from public.billing_verified_businesses where id=foreign_business)
    or exists(select from public.billing_verified_business_workspaces where brand_id=second_brand) then
    raise exception 'An approval replay changed another workspace or left a partial binding';
  end if;

  update public.billing_verified_businesses set trial_subscription_id=previous_trial,trial_consumed_at=now() where id=business;
  if teviq_billing_private.bind_staging_verified_business(second_brand,business,'user_BindingQAOther',operator,
      'fixture-qa-second') <> 'bound' then
    raise exception 'The audited second workspace could not be linked to its canonical business';
  end if;
  if public.customer_credit_trial_status(second_brand,'user_BindingQAOther') <> 'used'
    or not exists(select from public.billing_verified_businesses where id=business
      and trial_subscription_id=previous_trial and trial_consumed_at is not null)
    or (select count(*) from teviq_billing_private.staging_verified_business_bindings where business_id=business)<>2
    or exists(select from public.billing_subscriptions where brand_id in(first_brand,second_brand)) then
    raise exception 'Binding the same business lost trial history or created billing state';
  end if;
end
$fixture$;
