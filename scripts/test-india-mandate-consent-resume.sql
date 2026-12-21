-- Use the reviewed contract fixture before the attestation expiry assertions.
do $resume_consent$
declare
  brand constant text := 'qa-regional-contract-india';
  actor constant text := 'user_RegionalContractindia';
  contract constant uuid := 'a49c516f-f5ad-4126-8649-63f883716a01';
  review constant uuid := 'beef0000-0000-4000-8000-000000000201';
  replacement constant uuid := 'beef0000-0000-4000-8000-000000000202';
  terms jsonb;
begin
  update public.billing_verified_businesses set trial_subscription_id=null,trial_consumed_at=null
    where id='d428e5ac-7073-4fc8-adb3-f9428bc624a1';
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    review,contract,'IN',pg_temp.regional_contract_fixture('india'),
    200,100,'fixture-tax','fixture-authorization',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '30 minutes',null
  );
  terms := public.read_reviewed_regional_mandate_consent(brand,actor);
  if terms->>'currency' is distinct from 'INR' or terms->>'netMinor' is distinct from '99900'
    or public.read_regional_mandate_consent_status(brand,actor)
      is distinct from jsonb_build_object('terms',terms,'accepted',false)
    or public.read_regional_mandate_consent_status(brand,'user_InvalidOwner') is not null
    or has_function_privilege('authenticated','public.read_regional_mandate_consent_status(text,text)','execute')
  then raise exception 'Current INR consent or owner boundary was incorrect'; end if;
  if public.accept_reviewed_regional_mandate_consent(brand,actor,terms) is distinct from 'accepted'
  then raise exception 'Could not save exact INR consent fixture'; end if;
  if public.read_regional_mandate_consent_status(brand,actor)
    is distinct from jsonb_build_object('terms',terms,'accepted',true)
  then raise exception 'Persisted consent did not survive reload'; end if;

  update teviq_billing_private.regional_mandate_consent_reviews set withdrawn_at=clock_timestamp() where id=review;
  insert into teviq_billing_private.regional_mandate_consent_reviews values (
    replacement,contract,'IN',pg_temp.regional_contract_fixture('india'),
    210,100,'fixture-revised-tax','fixture-authorization',clock_timestamp()-interval '1 minute',
    clock_timestamp()+interval '30 minutes',null
  );
  if public.read_regional_mandate_consent_status(brand,actor)->>'accepted' is distinct from 'false'
    or public.read_regional_mandate_consent_status(brand,actor)#>>'{terms,reviewId}' is distinct from replacement::text
  then raise exception 'The replacement review reused the earlier consent'; end if;
  update public.client_workspace_owners set owner_user_id='user_RegionalContractNewOwner' where brand_id=brand;
  if public.read_regional_mandate_consent_status(brand,actor) is not null
    or public.read_regional_mandate_consent_status(brand,'user_RegionalContractNewOwner') is not null
  then raise exception 'Workspace transfer retained consent access'; end if;
end;
$resume_consent$;
