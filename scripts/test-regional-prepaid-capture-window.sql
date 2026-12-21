-- Exercise grant issuance on the current INR paid fixture, then simulate
-- delayed receipt delivery using historical, whole-second event times.
do $window$
declare
  brand constant text := 'qa-regional-contract-india';
  actor constant text := 'user_RegionalContractindia';
  initial_quote constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e41';
  now_epoch constant bigint := floor(extract(epoch from clock_timestamp()));
  paid_end constant timestamptz := clock_timestamp()+interval '1 hour';
  suffix text;
  quote_id uuid;
  provider_order text;
  evidence jsonb;
  grant_result jsonb;
  payment_epoch bigint;
  event_epoch bigint;
  expected text;
begin
  if has_function_privilege('authenticated','public.authorize_regional_prepaid_checkout(text,text,uuid,text,text)','execute')
    or has_function_privilege('service_role','public.record_verified_regional_prepaid_capture(text,text,text,text,bigint,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_checkout_windows','insert,update,delete')
  then raise exception 'Checkout timing protection can be bypassed by browser or legacy receipt writer'; end if;

  update public.billing_subscriptions set paid_until=paid_end,provider_status='active'
    where id='12425c05-6d6b-443a-ba44-4482b4c55e42';
  update public.billing_subscription_payments set period_end=paid_end where payment_id='pay_RegionalCheckoutFixture';
  update public.ai_usage_cycles set period_end=paid_end where source_payment_id='pay_RegionalCheckoutFixture';
  update public.ai_trial_limits set ends_at=paid_end where brand_id=brand;

  if public.authorize_regional_prepaid_checkout(brand,actor,initial_quote,'rzp_test_Fixture','order_Wrong') is not null
  then raise exception 'An unrelated provider order obtained a checkout window'; end if;
  grant_result := public.authorize_regional_prepaid_checkout(brand,actor,initial_quote,'rzp_test_Fixture','order_RegionalCheckout');
  if grant_result->>'accessMode' is distinct from 'paid' or
    public.authorize_regional_prepaid_checkout(brand,actor,initial_quote,'rzp_test_Fixture','order_RegionalCheckout') is distinct from grant_result
  then raise exception 'Exact checkout grant was lost or extended'; end if;

  foreach suffix in array array['1','2','3','4','5'] loop
    quote_id := ('12425c05-6d6b-443a-ba44-4482b4c55e5'||suffix)::uuid;
    provider_order := 'order_Window'||suffix;
    evidence := public.issue_reviewed_regional_prepaid_quote(brand,actor,quote_id,'fixture-inr-v1')->'quote';
    if public.accept_reviewed_regional_prepaid_quote(brand,actor,quote_id,'regional-prepaid-v1',evidence) <> 'accepted'
    then raise exception 'Window fixture quote was not accepted'; end if;
    evidence := public.claim_regional_prepaid_provider_order(brand,actor,quote_id,'rzp_test_Fixture');
    if evidence->>'status' is distinct from 'claimed' or
      public.bind_reviewed_regional_prepaid_order(brand,actor,quote_id,provider_order,'INR','credit-recharge-inr-v2',11800,
        (evidence->>'claimedEpoch')::bigint) is distinct from 'bound'
    then raise exception 'Window fixture order failed'; end if;

    if suffix <> '5' then
      insert into teviq_billing_private.regional_prepaid_checkout_windows values
        (quote_id,actor,'paid',to_timestamp(now_epoch-60)+interval '0.25 seconds',to_timestamp(now_epoch-10));
    end if;
    payment_epoch := case suffix when '3' then now_epoch-60 when '4' then null else now_epoch-50 end;
    event_epoch := case suffix when '2' then now_epoch-10 else now_epoch-20 end;
    if public.record_verified_regional_prepaid_capture(brand,provider_order,'pay_Window'||suffix,'INR',11800,
      'evt_window_'||suffix,repeat(suffix,64),payment_epoch,event_epoch) is distinct from 'recorded'
    then raise exception 'Signed evidence was discarded for timing case %',suffix; end if;

    expected := case suffix when '1' then 'posted' else 'capture_timing_review_required' end;
    if public.post_verified_regional_prepaid_capture(quote_id,brand,provider_order,'pay_Window'||suffix,
      'credit-recharge-inr-v2','INR',11800) is distinct from expected
    then raise exception 'Unexpected capture timing decision for case %',suffix; end if;
  end loop;
end;
$window$;
