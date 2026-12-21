-- Uses the reviewed regional contract fixtures in a rollback savepoint.
do $regional_owner_caps$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a02';
  first_request constant uuid := 'db8fb14a-fc06-4743-bb1c-cac43f237f01';
  next_request constant uuid := 'db8fb14a-fc06-4743-bb1c-cac43f237f02';
  policy jsonb;
begin
  if has_function_privilege('authenticated','public.read_owner_regional_spending_caps(text,text)','execute')
    or has_function_privilege('anon','public.save_owner_regional_spending_caps(text,text,uuid,uuid,uuid,bigint,bigint,text)','execute')
  then raise exception 'Regional cap settings escaped the server boundary'; end if;
  policy := public.read_owner_regional_spending_caps(brand,actor);
  if policy->>'currency' is distinct from 'USD'
    or policy->>'contractRequestId' is distinct from contract::text
    or policy->>'policyRequestId' is not null
    or public.read_owner_regional_spending_caps(brand,'user_WrongRegionalOwner') is not null
  then raise exception 'Reviewed owner and currency did not scope the initial cap'; end if;

  if public.save_owner_regional_spending_caps(brand,actor,first_request,contract,null,9007199254740993,0,'America/Sao_Paulo')
    is distinct from 'recorded'
  then raise exception 'Exact original-currency caps were not recorded'; end if;
  if public.save_owner_regional_spending_caps(brand,actor,next_request,contract,null,null,null,'America/Sao_Paulo')
    is distinct from 'policy_changed'
    or public.save_owner_regional_spending_caps(brand,actor,next_request,contract,first_request,null,null,'America/Sao_Paulo')
    is distinct from 'recorded'
    or public.save_owner_regional_spending_caps(brand,actor,first_request,contract,null,9007199254740993,0,'America/Sao_Paulo')
    is distinct from 'already_recorded'
    or public.save_owner_regional_spending_caps(brand,actor,first_request,contract,null,1,0,'America/Sao_Paulo')
    is distinct from 'policy_conflict'
  then raise exception 'Concurrent edit fencing or same-request replay did not preserve cap history'; end if;
  policy := public.read_owner_regional_spending_caps(brand,actor);
  if policy->>'policyRequestId' is distinct from next_request::text
    or policy->>'cycleCapSubminor' is not null or policy->>'dailyCapSubminor' is not null
    or not exists (select from teviq_billing_private.regional_paid_usage_cap_policies
      where request_id=first_request and daily_cap_subminor=9007199254740993 and cycle_cap_subminor=0)
  then raise exception 'Historical replay changed optional paid-use caps'; end if;

  update public.client_workspace_owners set owner_user_id='user_NewRegionalCapOwner' where brand_id=brand;
  if public.read_owner_regional_spending_caps(brand,actor) is not null
    or public.save_owner_regional_spending_caps(brand,actor,first_request,contract,null,9007199254740993,0,'America/Sao_Paulo')
    is distinct from 'policy_unavailable'
  then raise exception 'Former owner retained regional cap settings authority'; end if;
end;
$regional_owner_caps$;
