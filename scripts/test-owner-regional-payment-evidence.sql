-- Reuse signed USD and older unsigned USD cycles; create an isolated signed INR example.
do $history$
declare
  global_brand constant text := 'qa-regional-contract-global';
  global_owner constant text := 'user_RegionalContractglobal';
  india_brand constant text := 'qa-regional-contract-second';
  india_owner constant text := 'user_RegionalContractsecond';
  india_plan constant text := 'plan_QaRegionalIndia';
  india_mandate constant text := 'sub_RegionalHistoryInr';
  cycle_start constant timestamptz := date_trunc('second',clock_timestamp())-interval '2 days';
  cycle_end constant timestamptz := cycle_start+interval '1 month';
  observed jsonb;
  signed record;
begin
  if has_function_privilege('anon','public.read_owner_regional_payment_evidence(text,text)','execute')
    or has_function_privilege('authenticated','public.read_owner_regional_payment_evidence(text,text)','execute')
    or not has_function_privilege('service_role','public.read_owner_regional_payment_evidence(text,text)','execute')
  then raise exception 'Original-currency payment history RPC leaked to a browser role'; end if;

  select * into strict signed from teviq_billing_private.regional_paid_cycles where invoice_id='inv_SignedRegional';
  observed := public.read_owner_regional_payment_evidence(global_brand,global_owner);
  if observed is distinct from jsonb_build_object('hasOlderPayments',false,'payments',jsonb_build_array(jsonb_build_object(
    'currency','USD','netMinor',1999,'taxMinor',100,'totalMinor',2099,
    'periodStart',signed.period_start,'periodEnd',signed.period_end,'paidAt',signed.provider_paid_at
  ))) then raise exception 'Signed USD history contains the wrong fields or unsigned payment rows: %',observed; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set expires_at=clock_timestamp()+interval '1 hour',withdrawn_at=null where provider_plan_id=india_plan;
  insert into teviq_billing_private.regional_credit_contract_reservations
    (brand_id,request_id,workspace_owner_id,business_id,country_code,policy_version,currency,commercial_version,provider_plan_id,terms)
  select india_brand,'12425c05-6d6b-443a-ba44-4482b4c55e90',india_owner,business_id,country_code,policy_version,currency,
    'credit-subscription-inr-v2',india_plan,'{"amountMinor":99900,"monthlyCredits":1000}'
  from teviq_billing_private.workspace_billing_country_bindings where brand_id=india_brand;
  insert into teviq_billing_private.regional_paid_mandates
    (provider_subscription_id,brand_id,owner_id,provider_plan_id,commercial_version,currency,
      net_minor,tax_minor,total_minor,setup_at,authorized_at,first_debit_at,review_reference,review_required)
  values (india_mandate,india_brand,india_owner,india_plan,'credit-subscription-inr-v2','INR',
    99900,17982,117882,cycle_start-interval '78 hours',cycle_start-interval '72 hours',cycle_start,'fixture-history-inr',false);
  if public.record_regional_subscription_charge_receipt(india_brand,india_mandate,india_plan,
    'pay_RegionalHistoryInr','inv_RegionalHistoryInr','INR',117882,'evt_RegionalHistoryInr',repeat('7',64))->>'status'
      is distinct from 'ready'
  then raise exception 'INR history fixture could not record the signed receipt'; end if;
  if public.record_verified_regional_paid_cycle(india_brand,india_mandate,'pay_RegionalHistoryInr','inv_RegionalHistoryInr',
    'INR',117882,cycle_start,cycle_end,cycle_start,'sha256:'||repeat('7',64)) is distinct from 'recorded'
  then raise exception 'INR history fixture did not post the signed paid cycle'; end if;

  observed := public.read_owner_regional_payment_evidence(india_brand,india_owner);
  if observed is distinct from jsonb_build_object('hasOlderPayments',false,'payments',jsonb_build_array(jsonb_build_object(
    'currency','INR','netMinor',99900,'taxMinor',17982,'totalMinor',117882,
    'periodStart',cycle_start,'periodEnd',cycle_end,'paidAt',cycle_start
  ))) then raise exception 'Signed INR history changed original amounts or exposed private evidence: %',observed; end if;

  if public.read_owner_regional_payment_evidence(india_brand,global_owner) is not null
    or public.read_owner_regional_payment_evidence(global_brand,india_owner) is not null
    or public.read_owner_regional_payment_evidence(global_brand,'user_RegionalContractVerifier') is not null
  then raise exception 'A foreign or platform actor obtained owner payment history'; end if;

  -- A revoked mandate is still evidence of the original payment. An approved
  -- owner transfer changes who reads the workspace record, not the record.
  update teviq_billing_private.regional_paid_mandates set revoked_at=clock_timestamp() where provider_subscription_id=india_mandate;
  update public.client_workspace_owners set owner_user_id='user_RegionalInvoiceSuccessor' where brand_id=india_brand;
  if public.read_owner_regional_payment_evidence(india_brand,india_owner) is not null
    or public.read_owner_regional_payment_evidence(india_brand,'user_RegionalInvoiceSuccessor') is distinct from observed
  then raise exception 'Owner transfer or revoked mandate changed the historical payment evidence'; end if;

  update teviq_billing_private.regional_paid_mandates
    set net_minor=net_minor+1,tax_minor=tax_minor-1 where provider_subscription_id=india_mandate;
  if public.read_owner_regional_payment_evidence(india_brand,'user_RegionalInvoiceSuccessor')->'payments' is distinct from '[]'::jsonb
  then raise exception 'The displayed tax could be altered without matching frozen commercial terms'; end if;
end;
$history$;
