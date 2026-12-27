-- Load in the disposable regional billing lifecycle before and after the migration.
insert into teviq_billing_private.regional_prepaid_packages
  (package_version,country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor,total_minor,
   review_reference,effective_at,expires_at)
values ('fixture-legacy-inr-200','IN','india-billing-country-v1','INR','credit-recharge-inr-v2',1000000,20000,0,0,20000,
  'fixture-legacy-inr-review',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour');

select public.issue_reviewed_regional_prepaid_quote('qa-regional-contract-india','user_RegionalContractindia',
  'b6d75fa8-b08a-43a8-99a1-4f61d79edc01','fixture-legacy-inr-200');

-- After installing the new tariff
insert into teviq_billing_private.regional_prepaid_packages
  (package_version,country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor,total_minor,
   review_reference,effective_at,expires_at)
values ('fixture-new-inr-199','IN','india-billing-country-v1','INR','credit-recharge-inr-v3',1000000,19900,0,0,19900,
  'fixture-new-inr-review',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour');

do $tariff$
declare
  brand constant text := 'qa-regional-contract-india';
  owner_id constant text := 'user_RegionalContractindia';
  old_quote constant uuid := 'b6d75fa8-b08a-43a8-99a1-4f61d79edc01';
  new_quote constant uuid := 'b6d75fa8-b08a-43a8-99a1-4f61d79edc02';
  old_terms jsonb;
  new_terms jsonb;
  start_epoch bigint := floor(extract(epoch from clock_timestamp()))-60;
  baseline jsonb;
  balance jsonb;
begin
  old_terms := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,old_quote,'fixture-legacy-inr-200');
  new_terms := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,new_quote,'fixture-new-inr-199');
  if (old_terms->>'status',old_terms->'quote'->>'totalMinor',old_terms->'quote'->>'priceVersion')
    is distinct from ('quoted','20000','credit-recharge-inr-v2')
    or (new_terms->>'status',new_terms->'quote'->>'totalMinor',new_terms->'quote'->>'priceVersion',new_terms->'quote'->>'creditTokens')
    is distinct from ('quoted','19900','credit-recharge-inr-v3','1000000')
    or public.issue_reviewed_regional_prepaid_quote(brand,owner_id,new_quote,'fixture-new-inr-199') is distinct from new_terms
    or public.issue_reviewed_regional_prepaid_quote(brand,owner_id,gen_random_uuid(),'fixture-legacy-inr-200')->>'status'
    is distinct from 'package_unavailable'
    or public.issue_reviewed_regional_prepaid_quote(brand,'user_Wrong',new_quote,'fixture-new-inr-199')->>'status'
    is distinct from 'workspace_unavailable'
  then raise exception 'Recharge tariff, replay or owner scope failed. Original quote: %, new quote: %', old_terms,new_terms; end if;

  baseline := public.read_owner_regional_prepaid_balance(brand,owner_id);
  if baseline is null then raise exception 'Original owner balance required'; end if;

  begin
    update teviq_billing_private.regional_prepaid_packages set tax_minor=1,total_minor=19901
      where package_version='fixture-new-inr-199';
    raise exception 'Package tax did not match the reviewed policy';
  exception when check_violation then null;
  end;
  begin
    insert into teviq_billing_private.regional_prepaid_orders
      (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
    values (new_quote,brand,'order_WrongTariff','credit-recharge-inr-v3','INR',1000000,20000,0,20000,'wrong-tariff');
    raise exception 'Historical amount was accepted for the new tariff';
  exception when check_violation then null;
  end;
  begin
    insert into teviq_billing_private.regional_prepaid_orders
      (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
    values (new_quote,brand,'order_WrongTotal','credit-recharge-inr-v3','INR',1000000,19900,0,20000,'wrong-total');
    raise exception 'Order total did not match its net and tax';
  exception when check_violation then null;
  end;

  insert into teviq_billing_private.regional_prepaid_orders
    (id,brand_id,provider_order_id,price_version,currency,credit_tokens,net_minor,tax_minor,total_minor,quote_evidence_reference)
  values (old_quote,brand,'order_LegacyTariff','credit-recharge-inr-v2','INR',1000000,20000,0,20000,'legacy-tariff'),
    (new_quote,brand,'order_NewTariff','credit-recharge-inr-v3','INR',1000000,19900,0,19900,'new-tariff');
  insert into teviq_billing_private.regional_prepaid_checkout_windows
    values (old_quote,owner_id,'paid',to_timestamp(start_epoch),to_timestamp(start_epoch+10)),
    (new_quote,owner_id,'paid',to_timestamp(start_epoch),to_timestamp(start_epoch+10));

  if public.record_verified_regional_prepaid_capture(brand,'order_NewTariff','pay_NewTariff','INR',20000,
    'evt_WrongTariff',repeat('a',64),start_epoch+2,start_epoch+4) is distinct from 'capture_mismatch'
    or public.record_verified_regional_prepaid_capture(brand,'order_NewTariff','pay_NewTariff','INR',19900,
    'evt_NewTariff',repeat('b',64),start_epoch+2,start_epoch+4) is distinct from 'recorded'
    or public.record_verified_regional_prepaid_capture(brand,'order_LegacyTariff','pay_LegacyTariff','INR',20000,
    'evt_LegacyTariff',repeat('c',64),start_epoch+2,start_epoch+4) is distinct from 'recorded'
  then raise exception 'Signed capture did not match the immutable order'; end if;

  if public.post_verified_regional_prepaid_capture(new_quote,brand,'order_NewTariff','pay_NewTariff','credit-recharge-inr-v2','INR',19900)
    is distinct from 'capture_mismatch'
    or public.post_verified_regional_prepaid_capture(new_quote,brand,'order_NewTariff','pay_NewTariff','credit-recharge-inr-v3','INR',19900)
    is distinct from 'posted'
    or public.post_verified_regional_prepaid_capture(new_quote,brand,'order_NewTariff','pay_NewTariff','credit-recharge-inr-v3','INR',19900)
    is distinct from 'already_posted'
    or public.post_verified_regional_prepaid_capture(old_quote,brand,'order_LegacyTariff','pay_LegacyTariff','credit-recharge-inr-v2','INR',20000)
    is distinct from 'posted'
  then raise exception 'Price-bound posting or replay failed'; end if;

  balance := public.read_owner_regional_prepaid_balance(brand,owner_id);
  if ((balance->>'postedTokens')::bigint-(baseline->>'postedTokens')::bigint,
      (balance->>'availableTokens')::bigint-(baseline->>'availableTokens')::bigint,
      balance->>'usagePriceVersion')
    is distinct from (2000000::bigint,2000000::bigint,baseline->>'usagePriceVersion')
    or teviq_billing_private.lock_regional_prepaid_funding_lot(brand,'INR',new_quote) is distinct from 1000000::bigint
    or public.read_owner_regional_prepaid_balance(brand,'user_Wrong') is not null
  then raise exception 'Mixed-tariff balance, caps, prepaid funding or isolation failed'; end if;
end;
$tariff$;
