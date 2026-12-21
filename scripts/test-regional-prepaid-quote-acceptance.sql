-- Continue the quote fixture in the same rollback transaction.
update teviq_billing_private.regional_prepaid_packages set withdrawn_at=null where package_version='fixture-usd-v1';
update teviq_billing_private.regional_credit_test_plan_attestations
  set withdrawn_at=null, expires_at=clock_timestamp()+interval '1 hour'
  where provider_plan_id='plan_QaRegionalGlobal';

do $privileges$
begin
  if has_function_privilege('anon','public.accept_reviewed_regional_prepaid_quote(text,text,uuid,text,jsonb)','execute')
    or has_function_privilege('authenticated','public.bind_reviewed_regional_prepaid_order(text,text,uuid,text,text,text,bigint,bigint)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_quote_acceptances','select,insert,update,delete')
  then raise exception 'Regional consent leaked to an app role'; end if;
end;
$privileges$;

set role service_role;
do $binding$
declare
  brand constant text := 'qa-regional-contract-global';
  owner_id constant text := 'user_RegionalContractglobal';
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e21';
  quote jsonb;
  epoch_now bigint;
begin
  quote := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'fixture-usd-v1')->'quote';
  if quote is null then raise exception 'Expected a reviewed quote'; end if;
  epoch_now := floor(extract(epoch from clock_timestamp()));
  if public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','USD','credit-recharge-usd-v1',500,epoch_now)
     <> 'consent_required' then raise exception 'Provider order bypassed consent'; end if;
  if public.accept_reviewed_regional_prepaid_quote(brand,'user_Other',quote_id,'regional-prepaid-v1',quote) <> 'quote_unavailable'
    or public.accept_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'wrong-version',quote) <> 'consent_mismatch'
    or public.accept_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'regional-prepaid-v1',quote || '{"totalMinor":499}')
      <> 'consent_mismatch' then raise exception 'Altered or unauthorized consent was accepted'; end if;
  if public.accept_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'regional-prepaid-v1',quote) <> 'accepted'
  then raise exception 'Exact consent failed'; end if;
  if public.accept_reviewed_regional_prepaid_quote(brand,owner_id,quote_id,'regional-prepaid-v1',quote) <> 'already_accepted'
  then raise exception 'Consent replay was not exact'; end if;

  epoch_now := floor(extract(epoch from clock_timestamp()));
  if public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','INR','credit-recharge-usd-v1',500,epoch_now)
      <> 'provider_order_mismatch'
    or public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','USD','credit-recharge-usd-v1',499,epoch_now)
      <> 'provider_order_mismatch'
    or public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','USD','credit-recharge-usd-v1',500,epoch_now-5)
      <> 'provider_order_mismatch'
  then raise exception 'Binding accepted the wrong amount, currency or creation time'; end if;

  if public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','USD','credit-recharge-usd-v1',500,epoch_now)
     <> 'bound' then raise exception 'Exact Test Mode order did not bind'; end if;
  if public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteConsent','USD','credit-recharge-usd-v1',500,epoch_now)
     <> 'already_bound'
    or public.bind_reviewed_regional_prepaid_order(brand,owner_id,quote_id,'order_QuoteOther','USD','credit-recharge-usd-v1',500,epoch_now)
     <> 'provider_order_conflict' then raise exception 'Binding replay allowed another provider order'; end if;
end;
$binding$;
reset role;

update teviq_billing_private.regional_credit_test_plan_attestations set withdrawn_at=clock_timestamp()
where provider_plan_id='plan_QaRegionalGlobal';
do $state$
declare
  quote_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e21';
begin
  if public.bind_reviewed_regional_prepaid_order('qa-regional-contract-global','user_RegionalContractglobal',quote_id,
    'order_QuoteConsent','USD','credit-recharge-usd-v1',500,floor(extract(epoch from clock_timestamp()))::bigint)
     <> 'provider_review_required' then raise exception 'Withdrawn provider review allowed another binding response'; end if;
  if not exists (select from teviq_billing_private.regional_prepaid_orders where id=quote_id and currency='USD'
    and credit_tokens=1253133 and net_minor=500 and tax_minor=0 and total_minor=500 and quote_evidence_reference='fixture-review-usd')
    or exists (select from teviq_billing_private.regional_prepaid_credits where order_id=quote_id)
  then raise exception 'Binding did not preserve reviewed terms or created credit prematurely'; end if;
end;
$state$;
