-- Run after the regional contract fixture in the same rollback transaction.
-- A synthetic USD mandate proves charge ingress and its signed-receipt fence.
do $signed_charge$
declare
  brand constant text := 'qa-regional-contract-global';
  subscription_id constant text := 'sub_RegionalSignedUSD';
  plan_id constant text := 'plan_QaRegionalGlobal';
  start_at constant timestamptz := date_trunc('second',clock_timestamp())-interval '1 day';
  end_at constant timestamptz := start_at+interval '30 days';
  digest constant text := repeat('a',64);
  receipt constant text := 'sha256:'||digest;
  recorded jsonb;
begin
  if has_function_privilege('authenticated',
    'public.record_regional_subscription_charge_receipt(text,text,text,text,text,text,integer,text,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_subscription_charge_receipts','select,insert,update,delete')
  then raise exception 'Signed receipt evidence is available outside the trusted ingress'; end if;
  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '1 hour' where provider_plan_id=plan_id;
  update teviq_billing_private.regional_paid_mandates set revoked_at=clock_timestamp() where brand_id=brand;
  insert into teviq_billing_private.regional_paid_mandates
    (provider_subscription_id,brand_id,owner_id,provider_plan_id,commercial_version,currency,net_minor,tax_minor,
     total_minor,setup_at,authorized_at,first_debit_at,review_reference,review_required)
  values (subscription_id,brand,'user_RegionalContractglobal',plan_id,'credit-subscription-usd-v1','USD',1999,100,2099,
    start_at-interval '78 hours',start_at-interval '72 hours',start_at,'fixture-signed-mandate',false);

  if public.record_verified_regional_paid_cycle(brand,subscription_id,'pay_SignedRegional','inv_SignedRegional',
    'USD',2099,start_at,end_at,start_at,receipt) is distinct from 'signed_receipt_required'
  then raise exception 'Paid cycle could bypass signed charge evidence'; end if;
  if public.record_regional_subscription_charge_receipt('foreign-workspace',subscription_id,plan_id,
    'pay_SignedRegional','inv_SignedRegional','USD',2099,'evt_SignedRegional',digest)->>'status' is distinct from 'unmatched'
    or public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,
    'pay_SignedRegional','inv_SignedRegional','INR',2099,'evt_SignedRegional',digest)->>'status' is distinct from 'receipt_mismatch'
  then raise exception 'Signed receipt crossed workspace or original currency'; end if;

  recorded := public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,
    'pay_SignedRegional','inv_SignedRegional','USD',2099,'evt_SignedRegional',digest);
  if recorded->>'status' is distinct from 'ready' or recorded->'mandate'->>'totalMinor' is distinct from '2099'
    or public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,
      'pay_SignedRegional','inv_SignedRegional','USD',2099,'evt_ReplayedRegional',digest) is distinct from recorded
  then raise exception 'Signed-body retry could not use the original reviewed mandate'; end if;
  if public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,
    'pay_SignedRegional','inv_SignedRegional','USD',2099,'evt_ChangedRegional',repeat('b',64))->>'status' is distinct from 'receipt_conflict'
  then raise exception 'Conflicting signed body displaced the original charge'; end if;

  if public.record_verified_regional_paid_cycle(brand,subscription_id,'pay_SignedRegional','inv_SignedRegional',
    'USD',2099,start_at,end_at,start_at,receipt) is distinct from 'recorded'
  then raise exception 'Exact signed charge was not persisted'; end if;
  if public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,
    'pay_SignedRegional','inv_SignedRegional','USD',2099,'evt_ReplayedRegional',digest)->>'status' is distinct from 'complete'
    or (select count(*) from teviq_billing_private.regional_subscription_charge_receipts
      where provider_subscription_id=subscription_id) <> 1
  then raise exception 'A complete charge was not acknowledged idempotently'; end if;
end;
$signed_charge$;
