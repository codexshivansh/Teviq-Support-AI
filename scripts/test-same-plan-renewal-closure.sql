do $$
declare
  tag text := replace(gen_random_uuid()::text, '-', '');
  brand text := 'qa-renewal-closure-' || tag;
  subscription_id uuid := gen_random_uuid();
  first_replacement uuid := gen_random_uuid();
  second_replacement uuid := gen_random_uuid();
  predecessor text := 'sub_QaRenewalOld' || tag;
  first_mandate text := 'sub_QaRenewalFirst' || tag;
  second_mandate text := 'sub_QaRenewalSecond' || tag;
  paid_boundary timestamptz := now() + interval '4 days';
  cancel_request timestamptz := now();
  consent text := 'renewal-autopay-2026-11-21-v1';
  saved_closure timestamptz;
begin
  if has_function_privilege('anon','public.record_same_plan_renewal_terminal_observation(uuid,uuid,text,text,text,timestamptz,text,boolean,text,text)','EXECUTE')
    or has_function_privilege('authenticated','public.record_same_plan_renewal_terminal_observation(uuid,uuid,text,text,text,timestamptz,text,boolean,text,text)','EXECUTE')
  then raise exception 'Unexpected customer access to the renewal closure RPC'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
    values(brand,'Same-plan closure QA','fashion','English',false);
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,
    consent_version,trial_started_at,trial_ends_at,access_started_at,provider_status,paid_until)
    values(subscription_id,brand,'user_QaRenewal'||tag,'starter-test-v1','plan_QaRenewal',predecessor,99900,'INR',
      '["widget"]',30,30000,'qa',now()-interval '40 days',now()-interval '40 days'+interval '78 hours',
      now()-interval '40 days'+interval '3 hours','completed',paid_boundary);
  insert into public.billing_mandate_replacements(id,subscription_id,old_provider_subscription_id,provider_subscription_id,
    provider_plan_id,plan_version,scheduled_start_at,consent_version,provider_status,cancel_requested_at)
    values(first_replacement,subscription_id,predecessor,first_mandate,
      'plan_QaRenewal','starter-test-v1',paid_boundary,consent,'created',cancel_request);

  set local role service_role;
  if public.record_same_plan_renewal_terminal_observation(subscription_id,first_replacement,predecessor,
    first_mandate,'created',null,'cancelled',false,null,null)
    or public.record_same_plan_renewal_terminal_observation(subscription_id,first_replacement,predecessor,
    second_mandate,'created',cancel_request,'cancelled',false,null,null)
    or public.record_same_plan_renewal_terminal_observation(subscription_id,first_replacement,predecessor,
    first_mandate,'created',cancel_request,'completed',false,null,null)
  then raise exception 'An unrelated or stale terminal observation closed the mandate'; end if;
  if not public.record_same_plan_renewal_terminal_observation(subscription_id,first_replacement,predecessor,
    first_mandate,'created',cancel_request,'cancelled',false,null,null)
  then raise exception 'A verified unused replacement did not close'; end if;
  select closed_at into saved_closure from public.billing_mandate_replacements where id=first_replacement;
  if saved_closure is null then raise exception 'The unused replacement closure was not recorded'; end if;
  reset role;

  insert into public.billing_mandate_replacements(id,subscription_id,old_provider_subscription_id,provider_subscription_id,
    provider_plan_id,plan_version,scheduled_start_at,consent_version,provider_status,cancel_requested_at)
    values(second_replacement,subscription_id,predecessor,second_mandate,
      'plan_QaRenewal','starter-test-v1',paid_boundary,consent,'created',cancel_request);
  set local role service_role;
  if not public.record_same_plan_renewal_terminal_observation(subscription_id,second_replacement,predecessor,
    second_mandate,'created',cancel_request,'cancelled',true,'inv_QaRenewal','pay_QaRenewal')
    or not public.record_same_plan_renewal_terminal_observation(subscription_id,second_replacement,predecessor,
      second_mandate,'cancelled',cancel_request,'cancelled',true,'inv_QaRenewal','pay_QaRenewal')
  then raise exception 'The conflicting first charge or its replay failed'; end if;
  if public.record_same_plan_renewal_terminal_observation(subscription_id,second_replacement,predecessor,
    second_mandate,'cancelled',cancel_request,'cancelled',false,null,null)
  then raise exception 'A later empty read released the renewal charge review'; end if;
  if not public.record_same_plan_renewal_terminal_observation(subscription_id,first_replacement,predecessor,
    first_mandate,'created',cancel_request,'cancelled',true,'inv_QaPriorRenewal','pay_QaPriorRenewal')
  then raise exception 'Late paid evidence was lost after an earlier verified closure'; end if;
  reset role;

  if not exists(select 1 from public.billing_subscriptions
    where id=subscription_id and provider_subscription_id=predecessor
      and paid_until=paid_boundary and renewal_charge_review_required)
    or exists(select 1 from public.billing_mandate_replacements
      where id=second_replacement and (closed_at is not null or activated_at is not null))
    or (select closed_at from public.billing_mandate_replacements where id=first_replacement) is distinct from saved_closure
    or (select count(*) from public.billing_renewal_charge_review_events e
      where e.replacement_id=second_replacement and e.source='same_plan_renewal'
      and e.reported_invoice_id='inv_QaRenewal' and e.reported_payment_id='pay_QaRenewal') <> 1
    or not exists(select 1 from public.billing_renewal_charge_review_events e
      where e.replacement_id=first_replacement and e.reported_invoice_id='inv_QaPriorRenewal')
  then raise exception 'Closure, paid coverage or immutable review evidence changed incorrectly'; end if;
end $$;
