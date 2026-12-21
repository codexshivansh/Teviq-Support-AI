-- Reuse the signed, bound orders in the enclosing lifecycle rollback.
do $rehearsal$
declare
  target_quote constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e53';
  paid_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e51';
  late_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e52';
  brand constant text := 'qa-regional-contract-india';
  actor constant text := 'user_RegionalContractVerifier';
  quote_owner constant text := 'user_RegionalContractindia';
  key_id constant text := 'rzp_test_Fixture';
  role_name text;
  observed jsonb;
  before_rows bigint;
  grant_at timestamptz;
  valid_epoch bigint;
begin
  foreach role_name in array array['anon','authenticated'] loop
    if has_function_privilege(role_name,'public.read_regional_prepaid_reconciliation_evidence(text,text,uuid,text)','execute')
    then raise exception 'Rehearsal evidence accessible to browser'; end if;
  end loop;
  if not has_function_privilege('service_role','public.read_regional_prepaid_reconciliation_evidence(text,text,uuid,text)','execute')
  then raise exception 'Server rehearsal evidence cannot be read'; end if;

  select authorized_at into strict grant_at
    from teviq_billing_private.regional_prepaid_checkout_windows where order_id=target_quote;
  valid_epoch := ceil(extract(epoch from grant_at))+1;
  update teviq_billing_private.regional_prepaid_quotes set quoted_at=grant_at-interval '3 seconds' where id=target_quote;
  update teviq_billing_private.regional_prepaid_quote_acceptances set accepted_at=grant_at-interval '2 seconds' where regional_prepaid_quote_acceptances.quote_id=target_quote;
  update teviq_billing_private.regional_prepaid_provider_order_claims set claimed_at=grant_at-interval '1 second' where regional_prepaid_provider_order_claims.quote_id=target_quote;
  update teviq_billing_private.regional_prepaid_capture_receipts set provider_payment_created_epoch=valid_epoch where order_id=target_quote;

  select count(*) into before_rows from teviq_billing_private.regional_prepaid_credits;
  observed := public.read_regional_prepaid_reconciliation_evidence(brand,actor,target_quote,key_id);
  if observed->>'status' is distinct from 'ready'
    or observed->'evidence'->'quote' is distinct from jsonb_build_object(
      'workspaceId',brand,'rechargeId',target_quote,'providerOrderId','order_Window3','market','india',
      'priceVersion','credit-recharge-inr-v2','currency','INR','totalMinor',11800
    )
    or observed->'evidence'->'receipt'->>'providerPaymentId' is distinct from 'pay_Window3'
    or observed->'evidence'->'receipt'->'paymentCreatedEpoch' is distinct from to_jsonb(valid_epoch)
    or (select count(*) from teviq_billing_private.regional_prepaid_credits) <> before_rows
  then raise exception 'Rehearsal did not return exact private evidence without posting: %',observed; end if;

  if public.read_regional_prepaid_reconciliation_evidence(brand,quote_owner,target_quote,key_id)->>'status'
      is distinct from 'operator_unavailable'
    or public.read_regional_prepaid_reconciliation_evidence(brand,actor,target_quote,'rzp_test_Rotated')->>'status'
      is distinct from 'review_unavailable'
    or public.read_regional_prepaid_reconciliation_evidence('qa-regional-contract-global',actor,target_quote,key_id)->>'status'
      is distinct from 'review_unavailable'
    or public.read_regional_prepaid_reconciliation_evidence(brand,actor,paid_id,key_id)->>'status'
      is distinct from 'review_unavailable'
    or public.read_regional_prepaid_reconciliation_evidence(brand,actor,late_id,key_id)->>'status'
      is distinct from 'review_unavailable'
  then raise exception 'Rehearsal accepted revoked actor, other key, foreign tenant or settled/late payment'; end if;

  update public.client_workspace_owners set owner_user_id='user_RegionalRehearsalChanged' where brand_id=brand;
  if public.read_regional_prepaid_reconciliation_evidence(brand,actor,target_quote,key_id)->>'status'
    is distinct from 'review_unavailable'
  then raise exception 'Rehearsal accepted old workspace owner'; end if;
  update public.client_workspace_owners set owner_user_id=quote_owner where brand_id=brand;

  insert into teviq_billing_private.regional_prepaid_adjustments
    (provider_event_id,order_id,provider_payment_id,event_kind)
    values ('evt_rehearsal_dispute',target_quote,'pay_Window3','dispute');
  if public.read_regional_prepaid_reconciliation_evidence(brand,actor,target_quote,key_id)->>'status'
    is distinct from 'review_unavailable'
  then raise exception 'Rehearsal accepted a signed adjustment'; end if;
end;
$rehearsal$;
