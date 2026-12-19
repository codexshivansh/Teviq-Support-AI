-- Run inside a transaction and roll back. All provider identifiers are fixtures.
do $$
declare
  suffix text := replace(gen_random_uuid()::text,'-','');
  brand text := 'renewal-review-qa-' || suffix;
  other_brand text := brand || '-other';
  mandate text := 'sub_QACurrent' || suffix;
  other_mandate text := 'sub_QAOther' || suffix;
  replacement_mandate text := 'sub_QAReplacement' || suffix;
  issue_invoice text := 'inv_QA' || suffix;
  issue_payment text := 'pay_QA' || suffix;
  target uuid := gen_random_uuid();
  other_target uuid := gen_random_uuid();
  replacement uuid := gen_random_uuid();
  trial_end timestamptz := date_trunc('second',now())-interval '2 days';
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Renewal review fixture','fashion','English',true),
    (other_brand,'Unrelated renewal fixture','fashion','English',true);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,
    access_started_at,provider_status,cancel_requested_at,cancelled_at)
  values (target,brand,brand||'-owner','starter-test-v1','plan_QA',mandate,99900,'INR','["widget"]',30,30000,'fixture',
    trial_end-interval '78 hours',trial_end,trial_end-interval '75 hours','cancelled',trial_end+interval '1 day',trial_end+interval '1 day'),
    (other_target,other_brand,other_brand||'-owner','starter-test-v1','plan_QA',other_mandate,99900,'INR','["widget"]',30,30000,
    'fixture',trial_end-interval '78 hours',trial_end,trial_end-interval '75 hours','completed',null,null);
  insert into public.billing_mandate_replacements(id,subscription_id,old_provider_subscription_id,provider_subscription_id,
    provider_plan_id,plan_version,scheduled_start_at,consent_version,
    reactivation_checkout_expires_at)
  values (replacement,other_target,other_mandate,replacement_mandate,'plan_QA','starter-test-v1',null,'fixture',
    now()+interval '1 hour');

  set local role service_role;
  if public.record_billing_renewal_charge_review(
      target,mandate,replacement_mandate,replacement,'subscription_reactivation','payment_requires_review',issue_invoice,null)
    or public.record_billing_renewal_charge_review(
      other_target,mandate,replacement_mandate,replacement,'subscription_reactivation','payment_requires_review',issue_invoice,null)
    or public.record_billing_renewal_charge_review(
      other_target,other_mandate,replacement_mandate,replacement,'scheduled_downgrade','payment_requires_review',issue_invoice,null)
    or public.record_billing_renewal_charge_review(
      other_target,other_mandate,other_mandate,null,'renewal_after_cancellation','charge_after_cancellation',issue_invoice,issue_payment)
  then raise exception 'Review linked an unrelated, stale or incompatible mandate'; end if;
  if exists(select from public.billing_renewal_charge_review_events where subscription_id in (target,other_target))
    or exists(select from public.billing_subscriptions where id in (target,other_target) and renewal_charge_review_required)
  then raise exception 'Denied evidence changed a hold or recorded an event'; end if;

  for retry in 1..2 loop
    if public.apply_verified_subscription_payment(target,mandate,issue_payment,issue_invoice,99900,'INR',
        trial_end,trial_end+interval '30 days',null) is distinct from 'renewal_review_required'
      or not public.record_billing_renewal_charge_review(
        other_target,other_mandate,replacement_mandate,replacement,'subscription_reactivation',
        'payment_requires_review',issue_invoice,null)
    then raise exception 'Expected valid review evidence'; end if;
  end loop;

  if (select count(*) from public.billing_renewal_charge_review_events where subscription_id in (target,other_target))<>2
    or not exists(select from public.billing_renewal_charge_review_events where subscription_id=target
      and source='renewal_after_cancellation' and (reported_invoice_id,reported_payment_id)=(issue_invoice,issue_payment))
    or not exists(select from public.billing_renewal_charge_review_events where subscription_id=other_target
      and replacement_id=replacement and observed_provider_subscription_id=replacement_mandate
      and reported_invoice_id=issue_invoice and reported_payment_id is null)
    or (select count(*) from public.billing_subscriptions where id in (target,other_target)
      and renewal_charge_review_required and not review_required and not subscription_refund_review_required
      and paid_until is null)<>2
    or exists(select from public.billing_subscription_payments where subscription_id in (target,other_target))
  then raise exception 'Review evidence was duplicated, inaccurate, or altered an unrelated entitlement or ledger'; end if;
  reset role;

  if has_function_privilege('anon','public.record_billing_renewal_charge_review(uuid,text,text,uuid,text,text,text,text)','execute')
    or has_function_privilege('authenticated','public.record_billing_renewal_charge_review(uuid,text,text,uuid,text,text,text,text)','execute')
    or has_table_privilege('authenticated','public.billing_renewal_charge_review_events','select')
    or has_table_privilege('service_role','public.billing_renewal_charge_review_events','insert,update,delete')
    or not has_table_privilege('service_role','public.billing_renewal_charge_review_events','select')
  then raise exception 'Review evidence must use the protected append-only recorder'; end if;
end $$;
