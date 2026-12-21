-- Synthetic package approvals are confined to this rollback fixture.
update public.client_workspace_owners set owner_user_id = 'user_RegionalContractindia'
where brand_id = 'qa-regional-contract-india';

insert into teviq_billing_private.regional_prepaid_packages
  (package_version,country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor,total_minor,
   review_reference,effective_at,expires_at)
values
  ('fixture-inr-v1','IN','india-billing-country-v1','INR','credit-recharge-inr-v2',500000,10000,1800,1800,11800,
   'fixture-review-inr',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour'),
  ('fixture-usd-v1','BR','qa-regional-contract-v1','USD','credit-recharge-usd-v1',1253133,500,0,0,500,
   'fixture-review-usd',clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour');

do $package_constraints$
begin
  begin
    insert into teviq_billing_private.regional_prepaid_packages
    select 'altered-tax',country_code,policy_version,currency,price_version,credit_tokens,net_minor,tax_bps,tax_minor+1,total_minor+1,
      review_reference,effective_at,expires_at,withdrawn_at
    from teviq_billing_private.regional_prepaid_packages where package_version='fixture-inr-v1';
    raise exception 'Altered tax was accepted';
  exception when check_violation then null; end;
  begin
    insert into teviq_billing_private.regional_prepaid_packages
    select 'altered-amount',country_code,policy_version,currency,price_version,credit_tokens+1000000,net_minor,tax_bps,tax_minor,total_minor,
      review_reference,effective_at,expires_at,withdrawn_at
    from teviq_billing_private.regional_prepaid_packages where package_version='fixture-usd-v1';
    raise exception 'Altered token quantity was accepted';
  exception when check_violation then null; end;
  if has_function_privilege('anon','public.issue_reviewed_regional_prepaid_quote(text,text,uuid,text)','execute')
    or has_function_privilege('authenticated','public.issue_reviewed_regional_prepaid_quote(text,text,uuid,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_packages','select,insert,update,delete')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_quotes','select,insert,update,delete')
  then raise exception 'Private recharge pricing leaked to an app role'; end if;
end;
$package_constraints$;

set role service_role;
do $quote$
declare
  in_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e11';
  us_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e12';
  in_brand constant text := 'qa-regional-contract-india';
  us_brand constant text := 'qa-regional-contract-global';
  in_owner constant text := 'user_RegionalContractindia';
  us_owner constant text := 'user_RegionalContractglobal';
  in_quote jsonb;
  us_quote jsonb;
begin
  in_quote := public.issue_reviewed_regional_prepaid_quote(in_brand,in_owner,in_id,'fixture-inr-v1');
  if in_quote->>'status' is distinct from 'quoted' or ((in_quote->'quote') - 'expiresAt') is distinct from jsonb_build_object(
    'quoteId',in_id,'packageVersion','fixture-inr-v1','priceVersion','credit-recharge-inr-v2','currency','INR',
    'creditTokens',500000,'netMinor',10000,'taxBasisPoints',1800,'taxMinor',1800,'totalMinor',11800
  ) then raise exception 'INR quote did not preserve reviewed price and tax'; end if;
  if public.issue_reviewed_regional_prepaid_quote(in_brand,in_owner,in_id,'fixture-inr-v1') is distinct from in_quote
  then raise exception 'Replay changed the reviewed quote or expiry'; end if;
  if public.issue_reviewed_regional_prepaid_quote(us_brand,us_owner,in_id,'fixture-usd-v1')->>'status' is distinct from 'quote_conflict'
    or public.issue_reviewed_regional_prepaid_quote(in_brand,in_owner,us_id,'fixture-usd-v1')->>'status' is distinct from 'package_unavailable'
    or public.issue_reviewed_regional_prepaid_quote(in_brand,'user_Foreign',in_id,'fixture-inr-v1')->>'status' is distinct from 'workspace_unavailable'
  then raise exception 'Regional quote crossed workspace, market or owner'; end if;
  us_quote := public.issue_reviewed_regional_prepaid_quote(us_brand,us_owner,us_id,'fixture-usd-v1');
  if us_quote->>'status' is distinct from 'quoted' or ((us_quote->'quote') - 'expiresAt') is distinct from jsonb_build_object(
    'quoteId',us_id,'packageVersion','fixture-usd-v1','priceVersion','credit-recharge-usd-v1','currency','USD',
    'creditTokens',1253133,'netMinor',500,'taxBasisPoints',0,'taxMinor',0,'totalMinor',500
  ) then raise exception 'USD quote did not preserve approved fractional credits'; end if;
end;
$quote$;
reset role;

update teviq_billing_private.regional_prepaid_quotes set quoted_at=clock_timestamp()-interval '10 minutes',
  expires_at=clock_timestamp()-interval '1 minute' where id='12425c05-6d6b-443a-ba44-4482b4c55e11';
update teviq_billing_private.regional_prepaid_packages set withdrawn_at=clock_timestamp() where package_version='fixture-usd-v1';

do $stale_quote$
begin
  if public.issue_reviewed_regional_prepaid_quote('qa-regional-contract-india','user_RegionalContractindia',
     '12425c05-6d6b-443a-ba44-4482b4c55e11','fixture-inr-v1')->>'status' is distinct from 'quote_expired'
    or public.issue_reviewed_regional_prepaid_quote('qa-regional-contract-global','user_RegionalContractglobal',
     '12425c05-6d6b-443a-ba44-4482b4c55e12','fixture-usd-v1')->>'status' is distinct from 'package_unavailable'
    or exists (select from teviq_billing_private.regional_prepaid_orders
      where id in ('12425c05-6d6b-443a-ba44-4482b4c55e11','12425c05-6d6b-443a-ba44-4482b4c55e12'))
  then raise exception 'Expired or withdrawn quote replayed or created an order'; end if;
end;
$stale_quote$;
