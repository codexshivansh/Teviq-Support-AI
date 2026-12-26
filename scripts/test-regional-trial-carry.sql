-- Load after the paid funding, unified trial, notification and carry migrations.
-- Run test-inr-mandate-timing.sql in a fresh isolated savepoint. The timing
-- fixture applies this seed before verified first-debit settlement.
create function pg_temp.seed_regional_trial_carry_fixture(
  p_brand text,p_subscription text,p_first_debit timestamptz
) returns void language plpgsql set search_path='' as $$
declare
  trial_id uuid;
  at_time timestamptz := p_first_debit - interval '1 hour';
  settled uuid := gen_random_uuid();
  unresolved uuid := gen_random_uuid();
begin
  update teviq_billing_private.regional_trials t
  set starts_at = mandate.authorized_at, expires_at = mandate.first_debit_at
  from teviq_billing_private.regional_paid_mandates mandate
  where t.brand_id = p_brand and t.provider_subscription_id = p_subscription
    and mandate.provider_subscription_id = p_subscription
  returning t.id into strict trial_id;
  if current_setting('teviq.fixture_suspend_trial_carry', true) = 'on' then
    update teviq_billing_private.regional_trials set suspended_at = p_first_debit where id = trial_id;
  elsif current_setting('teviq.fixture_withdraw_trial_carry', true) = 'on' then
    update teviq_billing_private.regional_paid_mandate_reviews set withdrawn_at = clock_timestamp()
      where id = trial_id;
  end if;
  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  values (settled,p_brand,at_time::date,'widget','trial-fixture',120000,at_time),
    (unresolved,p_brand,at_time::date,'widget','trial-fixture',50000,at_time);
  update public.ai_usage_events set status='completed',prompt_tokens=80000,completion_tokens=20000,
    total_tokens=100000,completed_at=at_time+interval '1 minute' where id=settled;
  insert into teviq_billing_private.regional_trial_holds
    (reservation_id,trial_id,operation_id,worker_id,max_tokens,held_cost_microrupees,usd_to_inr,
     input_picousd,output_picousd,cached_input_picousd,dispatch_before,actual_tokens,actual_cost_microrupees,
     receipt_digest,settled_at)
  values
    (settled,trial_id,gen_random_uuid(),gen_random_uuid(),120000,10000,84,1,1,1,p_first_debit,100000,9000,
     repeat('b',64),at_time+interval '1 minute'),
    (unresolved,trial_id,gen_random_uuid(),gen_random_uuid(),50000,5000,84,1,1,1,p_first_debit,null,null,null,null);
end;
$$;

create function pg_temp.settle_regional_trial_carry_fixture(
  p_brand text,p_payment text,p_contract uuid,p_inbox bigint,p_tokens integer
) returns uuid language plpgsql set search_path='' as $$
declare
  hold_id uuid := gen_random_uuid();
  dispatch_id uuid := gen_random_uuid();
  request_ref text := 'req_carryfixture_' || p_inbox::text;
  completion_ref text := 'chatcmpl-carryfixture_' || p_inbox::text;
  at_time timestamptz := clock_timestamp();
  deadline timestamptz := at_time + interval '1 minute';
begin
  -- Plant only the sealed mock usage evidence. Settlement uses the real shared
  -- funding function. No provider, paid capture or AI dispatch is contacted.
  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens,created_at)
  values (hold_id,p_brand,at_time::date,'whatsapp','paid-fixture',p_tokens,at_time);
  insert into teviq_billing_private.regional_funded_admissions
    (reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,reply_operation_id,
      usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,funding_mode)
  values (hold_id,p_brand,'INR','whatsapp',p_contract,p_payment,p_inbox,gen_random_uuid(),
    'credit-recharge-inr-v2',20000,p_tokens,at_time,deadline,'paid_included');
  insert into teviq_billing_private.regional_groq_dispatches
    (reservation_id,dispatch_id,worker_id,claimed_at,dispatch_before)
  values (hold_id,dispatch_id,gen_random_uuid(),at_time,deadline);
  insert into teviq_billing_private.groq_receipt_identities
    (reservation_id,funding_rail,provider_request_id,completion_id)
  values (hold_id,'regional',request_ref,completion_ref);
  insert into teviq_billing_private.regional_groq_receipts
    (reservation_id,dispatch_id,provider_request_id,completion_id,prompt_tokens,completion_tokens,total_tokens,over_ceiling)
  values(hold_id,dispatch_id,request_ref,completion_ref,p_tokens-1,1,p_tokens,false);
  if teviq_billing_private.settle_regional_paid_included_usage(p_brand,hold_id,dispatch_id) is distinct from 'settled'
    or teviq_billing_private.settle_regional_paid_included_usage(p_brand,hold_id,dispatch_id) is distinct from 'already_settled'
  then raise exception 'carry-aware paid settlement/replay failed'; end if;
  return hold_id;
end;
$$;

create function pg_temp.assert_regional_trial_carry()
returns void language plpgsql set search_path='' as $$
declare
  brand constant text := 'qa-regional-contract-india-72h';
  payment constant text := 'pay_IndiaFirst';
  grant_row teviq_billing_private.regional_trial_carry_grants%rowtype;
  cycle teviq_billing_private.regional_paid_cycles%rowtype;
  billing jsonb;
  safety jsonb;
  first_reservation uuid;
  second_reservation uuid;
begin
  select * into strict cycle from teviq_billing_private.regional_paid_cycles where payment_id=payment;
  select * into strict grant_row from teviq_billing_private.regional_trial_carry_grants where payment_id=payment;
  if (grant_row.token_cap,grant_row.committed_tokens,grant_row.carried_tokens,grant_row.expires_at)
     is distinct from (500000::bigint,150000::bigint,350000::bigint,cycle.period_end)
    or cycle.included_tokens<>1000000
    or teviq_billing_private.regional_carried_trial_tokens(payment,grant_row.expires_at)<>0
    or teviq_billing_private.regional_carried_trial_tokens(payment,grant_row.recorded_at-interval '1 microsecond')<>0
    or teviq_billing_private.regional_carried_trial_tokens('pay_OtherCycle',grant_row.recorded_at)<>0
  then raise exception 'carry principal, unresolved holds or expiry did not match'; end if;
  if (select count(*) from teviq_billing_private.workspace_notifications
      where brand_id=brand and kind='trial_credits_carried' and source_key='regional:'||payment
        and credit_tokens=350000 and total_tokens=1350000)<>1
    or has_table_privilege('anon','teviq_billing_private.regional_trial_carry_grants','select')
    or has_table_privilege('authenticated','teviq_billing_private.regional_trial_carry_usage','select')
  then raise exception 'carry notice was duplicated, unfunded or public'; end if;

  billing := teviq_billing_private.resolve_signed_regional_paid_included_allowance(brand,'INR','widget');
  if (billing->>'includedAllowanceTokens')::bigint is distinct from 1350000
  then raise exception 'verified carry was invisible to paid admission: %',billing; end if;
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    brand,'INR',(billing->>'contractRequestId')::uuid,payment);
  if (safety->>'maxTokensPerDay',safety->>'maxCallsPerDay') is distinct from ('100000','30')
    or (safety->>'maxTokensPerDay')::bigint * 28 < 2500000
    or teviq_billing_private.resolve_regional_paid_daily_safety(brand,'USD',(billing->>'contractRequestId')::uuid,payment) is not null
  then raise exception 'Active paid headroom, call limit or currency guard did not match: %', safety; end if;
  insert into public.ai_trial_limits
    (brand_id,enabled,access_mode,no_cap,starts_at,ends_at,max_calls_per_day,max_tokens_per_day)
    values (brand,true,'paid',false,cycle.period_start,cycle.period_end,12,45000);
  safety := teviq_billing_private.resolve_regional_paid_daily_safety(
    brand,'INR',(billing->>'contractRequestId')::uuid,payment);
  if (safety->>'maxTokensPerDay',safety->>'maxCallsPerDay') is distinct from ('45000','12')
  then raise exception 'Explicit stricter workspace limits were lost: %', safety; end if;
  delete from public.ai_trial_limits where brand_id=brand;
  first_reservation := pg_temp.settle_regional_trial_carry_fixture(
    brand,payment,(billing->>'contractRequestId')::uuid,390001,300000);
  second_reservation := pg_temp.settle_regional_trial_carry_fixture(
    brand,payment,(billing->>'contractRequestId')::uuid,390002,1025000);
  if not exists(select from teviq_billing_private.regional_trial_carry_usage
      where reservation_id=first_reservation and trial_carried_tokens=300000 and paid_included_tokens=0)
    or not exists(select from teviq_billing_private.regional_trial_carry_usage
      where reservation_id=second_reservation and trial_carried_tokens=50000 and paid_included_tokens=975000)
    or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1325000
  then raise exception 'paid usage lost priority or separate credit source attribution'; end if;
end;
$$;

-- Reuse the same staged fixture in a fresh savepoint with trial ineligibility applied
-- before recording its valid paid charge. The normal subscription remains paid.
create function pg_temp.assert_ineligible_trial_did_not_carry()
returns void language plpgsql set search_path='' as $$
begin
  if not exists(select from teviq_billing_private.regional_paid_cycles
      where payment_id='pay_IndiaFirst' and included_tokens=1000000)
    or exists(select from teviq_billing_private.regional_trial_carry_grants where payment_id='pay_IndiaFirst')
    or exists(select from teviq_billing_private.workspace_notifications
      where brand_id='qa-regional-contract-india-72h' and kind='trial_credits_carried')
  then raise exception 'Ineligible trial added paid credit or interfered with the ordinary paid cycle'; end if;
end;
$$;
