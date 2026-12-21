-- Scoped original-currency synthetic evidence. The fixture seals parent and
-- dispatch rows directly to isolate the actual receipt and settlement routines.
do $split$
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalAdmissionNative';
  contract constant uuid := 'beef0000-0000-4000-8000-000000000031';
  lot_a constant uuid := 'beef0000-0000-4000-8000-000000000033';
  lot_b constant uuid := 'beef0000-0000-4000-8000-000000000034';
  worker constant uuid := 'beef0000-0000-4000-8000-000000000011';
  hold_a constant uuid := 'beef0000-0000-4000-8000-000000000091';
  hold_b constant uuid := 'beef0000-0000-4000-8000-000000000092';
  prior constant uuid := 'beef0000-0000-4000-8000-000000000093';
  attempt_a constant uuid := 'beef0000-0000-4000-8000-000000000094';
  attempt_b constant uuid := 'beef0000-0000-4000-8000-000000000095';
  payment constant text := 'pay_AdmissionNative';
  captured_epoch bigint := floor(extract(epoch from clock_timestamp()))-30;
  started timestamptz := clock_timestamp();
  caps record;
  balance jsonb;
  race integer;
begin
  if has_function_privilege('service_role','teviq_billing_private.settle_regional_paid_split_usage(text,uuid,uuid)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_funding_returns','select,insert,update,delete')
  then raise exception 'Split settlement exposed private funding'; end if;

  insert into teviq_billing_private.regional_prepaid_orders
    (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
  values(lot_b,brand,'order_SplitSecondLot','credit-recharge-usd-v1','USD',1253133,500,0,500,'fixture-split-second-lot');
  insert into teviq_billing_private.regional_prepaid_checkout_windows values
    (lot_b,actor,'grace',to_timestamp(captured_epoch-10),to_timestamp(captured_epoch+15));
  if public.record_verified_regional_prepaid_capture(brand,'order_SplitSecondLot','pay_SplitSecondLot','USD',500,
    'evt_SplitSecondLotCapture',repeat('d',64),captured_epoch,captured_epoch+2) is distinct from 'recorded'
    or public.post_verified_regional_prepaid_capture(lot_b,brand,'order_SplitSecondLot','pay_SplitSecondLot',
      'credit-recharge-usd-v1','USD',500) is distinct from 'posted'
  then raise exception 'Failed to post synthetic second prepaid lot'; end if;

  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
  values(prior,brand,current_date,'whatsapp','fixture',999500);
  insert into teviq_billing_private.regional_funded_admissions
    (reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,
    reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,funding_mode)
  values(prior,brand,'USD','whatsapp',contract,payment,291,prior,'credit-recharge-usd-v1',399,999500,started,
    started+interval '5 minutes','paid_included');

  for race in 1..3 loop
    begin
      insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
      values (hold_a,brand,current_date,'whatsapp','fixture',400),(hold_b,brand,current_date,'whatsapp','fixture',600);
      insert into teviq_billing_private.regional_funded_admissions
        (reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,
        reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,
        funding_mode,included_hold_tokens)
      values (hold_a,brand,'USD','whatsapp',contract,payment,292,hold_a,'credit-recharge-usd-v1',399,400,started,
          started+interval '5 minutes','paid_included',null);
      if teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',hold_b,lot_a,250) is distinct from 'held'
        or teviq_billing_private.hold_regional_prepaid_tokens(brand,'USD',hold_b,lot_b,250) is distinct from 'held'
      then raise exception 'Split prepaid holds were unavailable'; end if;
      insert into teviq_billing_private.regional_funded_admissions
        (reservation_id,brand_id,currency,channel,contract_request_id,paid_cycle_payment_id,inbox_id,
        reply_operation_id,usage_price_version,rate_subminor_per_token,maximum_tokens,admitted_at,execution_before,
        funding_mode,included_hold_tokens)
      values (hold_b,brand,'USD','whatsapp',contract,payment,293,hold_b,'credit-recharge-usd-v1',399,600,started,
          started+interval '5 minutes','paid_included_prepaid',100);
      insert into teviq_billing_private.regional_groq_dispatches
        (reservation_id,worker_id,dispatch_id,claimed_at,dispatch_before)
      values (hold_a,worker,attempt_a,started,started+interval '4 minutes'),
        (hold_b,worker,attempt_b,started,started+interval '4 minutes');

      if teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
        or teviq_billing_private.settle_regional_paid_included_usage(brand,hold_a,attempt_a) is distinct from 'recovery_required'
        or teviq_billing_private.settle_regional_paid_included_usage(brand,hold_b,attempt_b) is distinct from 'settlement_unavailable'
      then raise exception 'Unsettled split lost its hold or accepted the wrong settlement mode'; end if;

      if teviq_billing_private.record_regional_groq_receipt(brand,hold_b,worker,attempt_b,
        'req_fixtureSplitBeta','chatcmpl-fixtureSplitBeta',200,500,50,550,null,null) is distinct from 'recorded'
      then raise exception 'Split receipt did not bind'; end if;
      if race<>1 then
        if teviq_billing_private.settle_regional_paid_split_usage(brand,hold_b,attempt_b) is distinct from 'settled'
          or teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_a)<>250
          or teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_b)<>200
          or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
        then raise exception 'A missing included receipt incorrectly reduced the original split'; end if;
      end if;
      if teviq_billing_private.record_regional_groq_receipt(brand,hold_a,worker,attempt_a,
        'req_fixtureSplitAlpha','chatcmpl-fixtureSplitAlpha',200,80,20,100,null,null) is distinct from 'recorded'
      then raise exception 'Included receipt did not bind'; end if;

      if race=3 then
        if public.record_signed_regional_prepaid_adjustment(brand,'order_SplitSecondLot','pay_SplitSecondLot','USD',500,
          'evt_SplitAdjustment','refund.processed','rfnd_SplitAdjustment',50,repeat('e',64)) is distinct from 'recorded'
          or teviq_billing_private.settle_regional_paid_included_usage(brand,hold_a,attempt_a) is distinct from 'lot_review_required'
          or exists (select from teviq_billing_private.regional_prepaid_funding_returns)
          or teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
        then raise exception 'Adjustment did not fence the whole correction'; end if;
        raise exception using errcode='TRP03',message='roll back adjustment fixture';
      end if;

      if teviq_billing_private.settle_regional_paid_included_usage(brand,hold_a,attempt_a) is distinct from 'settled'
      then raise exception 'Included settlement did not complete'; end if;
      if race=1 and teviq_billing_private.settle_regional_paid_split_usage(brand,hold_b,attempt_b) is distinct from 'settled'
      then raise exception 'Split settlement did not complete'; end if;

      if teviq_billing_private.sum_regional_paid_included_commitments(payment)<>1000000
        or teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_a)<>150
        or teviq_billing_private.sum_effective_regional_prepaid_commitments(lot_b)<>0
      then raise exception 'Settlement orders did not converge on the same included use and lot balances'; end if;

      if race=2 and ((select actual_tokens from teviq_billing_private.regional_prepaid_allocations
          where reservation_id=hold_b and order_id=lot_b)<>200
        or (select tokens from teviq_billing_private.regional_prepaid_funding_returns
          where source_reservation_id=hold_a and charged_reservation_id=hold_b and order_id=lot_a)<>100
        or (select tokens from teviq_billing_private.regional_prepaid_funding_returns
          where source_reservation_id=hold_a and charged_reservation_id=hold_b and order_id=lot_b)<>200)
      then raise exception 'A correction did not preserve the original allocations and restore the last lot first'; end if;
      select * into caps from teviq_billing_private.read_regional_prepaid_cap_commitments(
        brand,'USD',payment,started-interval '1 hour',started+interval '1 hour');
      balance := teviq_billing_private.read_owner_regional_prepaid_balance(brand,actor,contract);
      if (caps.day_spent,caps.cycle_spent) is distinct from (59850::numeric,59850::numeric)
        or (balance->>'consumedTokens',balance->>'heldTokens',balance->>'availableTokens')
          is distinct from ('150','0','2506116')
        or teviq_billing_private.settle_regional_paid_included_usage(brand,hold_a,attempt_a) is distinct from 'already_settled'
        or teviq_billing_private.settle_regional_paid_split_usage(brand,hold_b,attempt_b) is distinct from 'already_settled'
      then raise exception 'Effective caps, original-currency owner balance or settlement replay mismatch'; end if;
      raise exception using errcode='TRP03',message='roll back order fixture';
    exception when sqlstate 'TRP03' then null;
    end;
  end loop;
end;
$split$;
