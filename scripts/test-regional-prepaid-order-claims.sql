-- Restore the fixture's provider review for the next quote.
update teviq_billing_private.regional_credit_test_plan_attestations
  set withdrawn_at=null, expires_at=clock_timestamp()+interval '1 hour'
  where provider_plan_id='plan_QaRegionalGlobal';

do $privileges$
begin
  if has_function_privilege('anon','public.claim_regional_prepaid_provider_order(text,text,uuid,text)','execute')
    or has_function_privilege('authenticated','public.claim_regional_prepaid_provider_order(text,text,uuid,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_prepaid_provider_order_claims','select,insert,update,delete')
  then raise exception 'Private dispatch claims leaked to an app role'; end if;
end;
$privileges$;

set role service_role;
do $claims$
declare
  brand constant text := 'qa-regional-contract-global';
  owner_id constant text := 'user_RegionalContractglobal';
  first_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e31';
  second_id constant uuid := '12425c05-6d6b-443a-ba44-4482b4c55e32';
  quote jsonb;
  claim jsonb;
  recovered jsonb;
begin
  quote := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,first_id,'fixture-usd-v1')->'quote';
  if public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_test_Fixture')->>'status'
     is distinct from 'consent_required' then raise exception 'Creation skipped quote consent'; end if;
  if public.accept_reviewed_regional_prepaid_quote(brand,owner_id,first_id,'regional-prepaid-v1',quote)
     is distinct from 'accepted' then raise exception 'Fixture consent failed'; end if;
  if public.claim_regional_prepaid_provider_order(brand,'user_Foreign',first_id,'rzp_test_Fixture')->>'status'
     is distinct from 'quote_unavailable'
    or public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_live_Fixture')->>'status'
     is distinct from 'provider_review_required' then raise exception 'An unscoped creation claim was allowed'; end if;

  claim := public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_test_Fixture');
  recovered := public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_test_Fixture');
  if claim->>'status' is distinct from 'claimed' or recovered->>'status' is distinct from 'recover' or
    claim->'quote' is distinct from quote or recovered->'quote' is distinct from quote or
    claim->'claimedEpoch' is distinct from recovered->'claimedEpoch'
  then raise exception 'Creation claim or recovery projection was not stable'; end if;
  if public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_test_Other')->>'status'
     is distinct from 'provider_review_required' then raise exception 'Recovery switched provider credentials'; end if;

  quote := public.issue_reviewed_regional_prepaid_quote(brand,owner_id,second_id,'fixture-usd-v1')->'quote';
  if public.accept_reviewed_regional_prepaid_quote(brand,owner_id,second_id,'regional-prepaid-v1',quote)
     is distinct from 'accepted' then raise exception 'Second fixture consent failed'; end if;
  if public.claim_regional_prepaid_provider_order(brand,owner_id,second_id,'rzp_test_Fixture')->>'status'
     is distinct from 'earlier_order_unresolved' then raise exception 'A new quote bypassed unresolved dispatch'; end if;
  if public.bind_reviewed_regional_prepaid_order(brand,owner_id,first_id,'order_ClaimRecovered','USD',
    'credit-recharge-usd-v1',500,(claim->>'claimedEpoch')::bigint) is distinct from 'bound'
  then raise exception 'Recovered provider order did not bind'; end if;
  if public.claim_regional_prepaid_provider_order(brand,owner_id,first_id,'rzp_test_Fixture')->>'status'
     is distinct from 'already_bound' then raise exception 'Bound quote requested another provider call'; end if;
  if public.claim_regional_prepaid_provider_order(brand,owner_id,second_id,'rzp_test_Fixture')->>'status'
     is distinct from 'claimed' then raise exception 'Resolved dispatch continued fencing later quotes'; end if;
end;
$claims$;
reset role;

update teviq_billing_private.regional_prepaid_quotes
  set quoted_at=clock_timestamp()-interval '10 minutes', expires_at=clock_timestamp()-interval '1 minute'
  where id='12425c05-6d6b-443a-ba44-4482b4c55e32';

do $expired_claim$
begin
  if public.claim_regional_prepaid_provider_order('qa-regional-contract-global','user_RegionalContractglobal',
    '12425c05-6d6b-443a-ba44-4482b4c55e32','rzp_test_Fixture')->>'status' is distinct from 'recover'
  then raise exception 'Expired unresolved claim could not be safely read back'; end if;
end;
$expired_claim$;
