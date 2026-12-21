-- Run after the signed charge fixture, inside the same rollback transaction.
do $dual_delivery$
declare
  brand constant text := 'qa-regional-contract-global';
  subscription_id constant text := 'sub_RegionalSignedUSD';
  plan_id constant text := 'plan_QaRegionalGlobal';
begin
  if has_function_privilege('authenticated','public.read_regional_subscription_charge_delivery(text,text,text,text,text,text,integer)','execute')
    or has_function_privilege('anon','public.read_regional_subscription_charge_delivery(text,text,text,text,text,text,integer)','execute')
  then raise exception 'Delivery routing exposed regional mandate identities to app roles'; end if;
  if public.read_regional_subscription_charge_delivery(brand,subscription_id,plan_id,'pay_PendingRegional',
    'inv_PendingRegional','USD',2099) is distinct from 'await_regional_receipt'
    or public.read_regional_subscription_charge_delivery('foreign',subscription_id,plan_id,'pay_SignedRegional',
    'inv_SignedRegional','USD',2099) is distinct from 'unmatched'
  then raise exception 'Receipt absence or foreign scope was acknowledged as regional'; end if;

  if public.read_regional_subscription_charge_delivery(brand,subscription_id,plan_id,'pay_SignedRegional',
    'inv_SignedRegional','INR',2099) is distinct from 'routing_conflict'
    or public.read_regional_subscription_charge_delivery(brand,subscription_id,plan_id,'pay_OtherRegional',
    'inv_SignedRegional','USD',2099) is distinct from 'routing_conflict'
    or public.read_regional_subscription_charge_delivery(brand,subscription_id,plan_id,'pay_SignedRegional',
    'inv_OtherRegional','USD',2099) is distinct from 'routing_conflict'
  then raise exception 'A conflicting charge was acknowledged'; end if;

  if public.record_regional_subscription_charge_receipt(brand,subscription_id,plan_id,'pay_PendingRegional',
    'inv_PendingRegional','USD',2099,'evt_PendingRegional',repeat('c',64))->>'status' is distinct from 'ready'
  then raise exception 'Expected the signed intake to record a pending receipt'; end if;
  if public.read_regional_subscription_charge_delivery(brand,subscription_id,plan_id,'pay_PendingRegional',
      'inv_PendingRegional','USD',2099) is distinct from 'regional_receipt_recorded'
    or exists (select from teviq_billing_private.regional_paid_cycles where payment_id='pay_PendingRegional')
  then raise exception 'A durable receipt did not safely acknowledge legacy delivery'; end if;
end;
$dual_delivery$;
