-- Reuse the claim and timing fixtures inside the lifecycle rollback.
do $reviews$
declare
  operator_id constant text := 'user_RegionalContractVerifier';
  india constant text := 'qa-regional-contract-india';
  global constant text := 'qa-regional-contract-global';
  unconfirmed constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e32';
  posted constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e51';
  late constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e52';
  valid constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e53';
  old_epoch bigint := floor(extract(epoch from clock_timestamp()))-40;
  page jsonb;
begin
  if has_function_privilege('anon','public.list_regional_prepaid_reviews(text,text,uuid)','execute')
    or has_function_privilege('authenticated','public.list_regional_prepaid_reviews(text,text,uuid)','execute')
    or not has_function_privilege('service_role','public.list_regional_prepaid_reviews(text,text,uuid)','execute')
  then raise exception 'The review projection is not service-only'; end if;
  if public.list_regional_prepaid_reviews(india,'user_RegionalContractindia',null)->>'status'
    is distinct from 'operator_unavailable'
  then raise exception 'The workspace owner accessed the platform review queue'; end if;

  page := public.list_regional_prepaid_reviews(global,operator_id,null);
  if page->'entries'->-1 is distinct from jsonb_build_object(
    'quoteId',unconfirmed,'currency','USD','totalMinor',500,
    'reason','provider_create_unconfirmed','creditPosted',false
  ) then raise exception 'Expired unconfirmed provider claim missing from review: %',page; end if;

  page := public.list_regional_prepaid_reviews(india,operator_id,null);
  if exists (select from jsonb_array_elements(page->'entries') e where (e->>'quoteId')::uuid in (posted,unconfirmed))
    or not exists (select from jsonb_array_elements(page->'entries') e where e->>'quoteId'=late::text
      and e->>'reason'='capture_timing_review_required')
  then raise exception 'Clean credit, other tenant, or late capture was misclassified'; end if;

  update teviq_billing_private.regional_prepaid_capture_receipts
    set provider_payment_created_epoch=old_epoch,provider_event_created_epoch=old_epoch
    where order_id=valid;
  insert into teviq_billing_private.regional_prepaid_adjustments (
    provider_event_id,order_id,provider_payment_id,event_kind
  ) values ('evt_review_fixture',posted,'pay_Window1','dispute');
  page := public.list_regional_prepaid_reviews(india,operator_id,null);
  if not exists (select from jsonb_array_elements(page->'entries') e where e->>'quoteId'=posted::text
      and e->>'reason'='adjustment_review_required' and (e->>'creditPosted')::boolean)
    or not exists (select from jsonb_array_elements(page->'entries') e where e->>'quoteId'=valid::text
      and e->>'reason'='provider_capture_verification_required' and not (e->>'creditPosted')::boolean)
  then raise exception 'Current local evidence was misclassified: %',page; end if;

  insert into teviq_billing_private.regional_prepaid_orders (
    id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference
  )
  select ('eeeeeeee-eeee-eeee-eeee-'||lpad(i::text,12,'0'))::uuid,india,'order_Review'||i,
    'credit-recharge-inr-v2','INR',500000,10000,1800,11800,'internal-reference'
  from generate_series(1,27) i;
  insert into teviq_billing_private.regional_prepaid_capture_receipts (
    order_id,provider_payment_id,provider_event_id,webhook_body_digest
  )
  select ('eeeeeeee-eeee-eeee-eeee-'||lpad(i::text,12,'0'))::uuid,'pay_Review'||i,'evt_review_'||i,repeat('a',64)
  from generate_series(1,27) i;

  page := public.list_regional_prepaid_reviews(india,operator_id,'eeeeeeee-eeee-eeee-eeee-000000000000');
  if jsonb_array_length(page->'entries')<>25 or page->>'nextAfterQuoteId' is distinct from 'eeeeeeee-eeee-eeee-eeee-000000000025'
  then raise exception 'Review page did not cap rows and return its keyset cursor'; end if;
  page := public.list_regional_prepaid_reviews(india,operator_id,(page->>'nextAfterQuoteId')::uuid);
  if jsonb_array_length(page->'entries')<>2 or page->>'nextAfterQuoteId' is not null
    or page->'entries'->0 is distinct from jsonb_build_object(
      'quoteId','eeeeeeee-eeee-eeee-eeee-000000000026','currency','INR','totalMinor',11800,
      'reason','capture_timing_review_required','creditPosted',false
    )
  then raise exception 'Review cursor or closed output disagreed with the stored evidence: %',page; end if;

  update public.platform_team_members set status='suspended' where user_id=operator_id;
  if public.list_regional_prepaid_reviews(india,operator_id,null)->>'status' is distinct from 'operator_unavailable'
  then raise exception 'A suspended platform owner kept review access'; end if;
end;
$reviews$;
