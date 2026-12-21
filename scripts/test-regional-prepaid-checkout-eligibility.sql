-- Synthetic INR paid and grace fixtures. The legacy subscription currency
-- constraint still prevents a real USD paid cycle.
do $checkout$
declare
  brand constant text := 'qa-regional-contract-india';
  owner_id constant text := 'user_RegionalContractindia';
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e41';
  subscription_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e42';
  mandate constant text := 'sub_RegionalCheckoutFixture';
  paid_start constant timestamptz := now()-interval '30 days';
  paid_end timestamptz := now()+interval '1 day';
  quote jsonb;
  claim jsonb;
  access jsonb;
begin
  if has_function_privilege('anon','public.read_eligible_regional_prepaid_checkout(text,text,uuid,text)','execute')
    or has_function_privilege('authenticated','public.read_eligible_regional_prepaid_checkout(text,text,uuid,text)','execute')
  then raise exception 'Regional checkout eligibility leaked to a browser role'; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set expires_at=clock_timestamp()+interval '1 hour' where provider_plan_id='plan_QaRegionalIndia';
  quote := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'fixture-inr-v1')->'quote';
  if public.accept_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'regional-prepaid-v1',quote)
    is distinct from 'accepted' then raise exception 'Fixture consent was not recorded'; end if;
  claim := public.claim_regional_prepaid_provider_order(brand,owner_id,quote_id,'rzp_test_Fixture');
  if claim->>'status' is distinct from 'claimed' or public.bind_reviewed_regional_prepaid_order(
    brand,owner_id,quote_id,'order_RegionalCheckout','INR','credit-recharge-inr-v2',11800,(claim->>'claimedEpoch')::bigint)
    is distinct from 'bound' then raise exception 'Fixture order was not bound'; end if;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'An unactivated contract could open checkout'; end if;

  insert into public.billing_subscriptions
    (id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,provider_status,
     amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
     trial_started_at,trial_ends_at,access_started_at)
    values (subscription_id,brand,owner_id,'starter-test-v1','plan_QaRegionalIndia',mandate,'active',
      99900,'INR','["widget","whatsapp","instagram"]',30,30000,'checkout-fixture',
      paid_start-interval '78 hours',paid_start,paid_start-interval '72 hours');
  if public.apply_subscription_payment_with_usage_cycle(subscription_id,mandate,'pay_RegionalCheckoutFixture',
    'inv_RegionalCheckoutFixture',99900,'INR',paid_start,paid_end,paid_start+interval '6 hours') is distinct from 'paid'
  then raise exception 'Paid invoice could not establish the eligibility fixture'; end if;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'Legacy paid price alone admitted regional checkout'; end if;
  update public.billing_subscriptions set plan_version='credit-subscription-inr-v2' where id=subscription_id;
  access := public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture');
  if access->>'accessMode' is distinct from 'paid' or access->>'providerOrderId' is distinct from 'order_RegionalCheckout'
    or access->>'totalMinor' is distinct from '11800'
    or public.read_eligible_regional_prepaid_checkout(brand,'user_Other',quote_id,'rzp_test_Fixture') is not null
    or public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Other') is not null
  then raise exception 'Paid mode did not retain exact order and authority'; end if;

  paid_end := clock_timestamp()-interval '1 hour';
  update public.billing_subscriptions set paid_until=paid_end,provider_status='pending' where id=subscription_id;
  update public.billing_subscription_payments set period_end=paid_end where payment_id='pay_RegionalCheckoutFixture';
  update public.ai_usage_cycles set period_end=paid_end where source_payment_id='pay_RegionalCheckoutFixture';
  update public.ai_trial_limits set ends_at=paid_end where brand_id=brand;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'Unverified failure admitted grace checkout'; end if;
  if not public.record_billing_renewal_observation(subscription_id,mandate,paid_end,'pending',clock_timestamp())
  then raise exception 'Failed to record the grace fixture observation'; end if;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture')->>'accessMode' is distinct from 'grace'
  then raise exception 'Verified grace did not admit checkout'; end if;

  update public.ai_trial_limits set enabled=false where brand_id=brand;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'Disabled paid access allowed recharge checkout'; end if;
  update public.ai_trial_limits set enabled=true where brand_id=brand;

  paid_end := clock_timestamp()-interval '48 hours';
  update public.billing_subscriptions set paid_until=paid_end where id=subscription_id;
  update public.billing_subscription_payments set period_end=paid_end where payment_id='pay_RegionalCheckoutFixture';
  update public.ai_usage_cycles set period_end=paid_end where source_payment_id='pay_RegionalCheckoutFixture';
  update public.ai_trial_limits set ends_at=paid_end where brand_id=brand;
  if not public.record_billing_renewal_observation(subscription_id,mandate,paid_end,'pending',clock_timestamp())
  then raise exception 'Failed to record expired grace observation'; end if;
  if public.read_eligible_regional_prepaid_checkout(brand,owner_id,quote_id,'rzp_test_Fixture') is not null
  then raise exception 'Checkout remained eligible after grace cutoff'; end if;
end;
$checkout$;
