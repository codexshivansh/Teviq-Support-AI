-- Run after all forward migrations against a disposable PostgreSQL database.
-- The caller wraps this file and test-reviewed-regional-credit-contract.sql
-- in one rollback transaction.
do $pilot_workspace$
declare
  brand constant text := 'qa-regional-pilot';
  actor constant text := 'user_RegionalTrialPilot';
  business uuid := gen_random_uuid();
begin
  insert into public.brands(id,brand_name,brand_category,support_language)
    values (brand,'Pilot fixture','Software','English');
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id)
    values (actor,brand,actor);
  insert into public.billing_verified_businesses(id) values (business);
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values (brand,business);
  if teviq_billing_private.bind_reviewed_workspace_billing_country(
    brand,business,actor,'user_RegionalContractVerifier','IN','india-billing-country-v1','trial-pilot-fixture'
  ) is distinct from 'bound' then raise exception 'Synthetic pilot rating country could not be verified'; end if;
end;
$pilot_workspace$;

do $trial$
declare
  brand constant text := 'qa-regional-contract-global';
  actor constant text := 'user_RegionalContractglobal';
  pilot_brand constant text := 'qa-regional-pilot';
  operator_id constant text := 'user_RegionalContractVerifier';
  review_id uuid := gen_random_uuid();
  pilot_id uuid := gen_random_uuid();
  contract_id uuid;
  install_id uuid := gen_random_uuid();
  origin constant text := 'https://trial.example.test';
  model constant text := 'trial-fixture';
  setup_at timestamptz := clock_timestamp()-interval '1 hour';
  pilot_expires timestamptz := clock_timestamp()+interval '1 hour';
  snapshot jsonb;
  trial teviq_billing_private.regional_trials%rowtype;
  outcome jsonb;
  ops uuid[] := array[]::uuid[];
  session_fp bytea;
  first_fp constant bytea := decode(repeat('01',32),'hex');
  last_fp constant bytea := decode(repeat('04',32),'hex');
  proof bytea;
  dispatch uuid;
  last_dispatch uuid;
begin
  if has_function_privilege('authenticated','public.claim_regional_trial_groq(text,uuid,uuid,uuid,bigint,bytea,text,text,integer,integer)','execute')
    or has_function_privilege('anon','public.grant_reviewed_regional_trial_pilot(text,text,uuid,timestamptz,text)','execute')
    or has_table_privilege('service_role','teviq_billing_private.regional_trial_holds','select,insert,update,delete')
    or has_function_privilege('service_role','teviq_billing_private.begin_regional_website_funded_call(text,uuid,bytea,text,integer,integer)','execute')
  then raise exception 'Trial authority leaked to a customer or direct table role'; end if;

  update teviq_billing_private.regional_credit_test_plan_attestations
    set withdrawn_at=null,expires_at=clock_timestamp()+interval '1 hour'
    where provider_plan_id in ('plan_QaRegionalIndia','plan_QaRegionalGlobal');
  select request_id into strict contract_id from teviq_billing_private.regional_credit_contract_reservations where brand_id=brand;
  if exists (select from teviq_billing_private.regional_trials where brand_id=brand)
  then raise exception 'A provisional contract activated a free trial'; end if;
  insert into teviq_billing_private.regional_paid_mandate_reviews (
    id,brand_id,owner_id,provider_subscription_id,provider_customer_id,authorization_payment_id,authorization_order_id,
    authorization_minor,currency,tax_minor,setup_at,authorized_at,expires_at,consent_reference,authorization_reference,tax_review_reference
  ) values (
    review_id,brand,actor,'sub_UnifiedTrial','cust_UnifiedTrial','pay_UnifiedTrial','order_UnifiedTrial',
    1,'USD',0,setup_at,setup_at+interval '10 minutes',clock_timestamp()+interval '30 minutes',
    'fixture-consent','fixture-verified-authorization','fixture-tax'
  );
  snapshot := public.read_reviewed_regional_mandate_setup(brand,operator_id,review_id)->'review';
  if snapshot is null or public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot||'{"totalMinor":1}')
       is distinct from 'review_mismatch'
    or exists (select from teviq_billing_private.regional_trials where brand_id=brand)
  then raise exception 'Unverified authorization activated a trial'; end if;
  if public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'provisioned'
    or public.provision_reviewed_regional_paid_mandate(brand,operator_id,review_id,snapshot) is distinct from 'already_provisioned'
  then raise exception 'Verified activation or exact provisioning replay failed'; end if;
  select * into strict trial from teviq_billing_private.regional_trials where brand_id=brand;
  if (trial.token_cap,trial.cost_cap_microrupees,trial.starts_at,trial.expires_at,trial.source)
    is distinct from (500000::bigint,30000000::bigint,setup_at+interval '10 minutes',setup_at+interval '78 hours','mandate')
    or not exists (select from public.billing_verified_businesses where id=trial.business_id
      and trial_subscription_id=trial.id and trial_consumed_at is not null)
    or public.grant_reviewed_regional_trial_pilot(brand,operator_id,pilot_id,pilot_expires,'duplicate business')
       is distinct from 'trial_unavailable'
  then raise exception 'Trial defaults, legacy-compatible schedule or lifetime slot changed'; end if;

  if public.reserve_reviewed_regional_credit_contract(
    pilot_brand,'user_RegionalTrialPilot',gen_random_uuid(),pg_temp.regional_contract_fixture('india')
  ) is distinct from 'reserved' then raise exception 'Could not reserve synthetic pilot contract'; end if;
  if public.grant_reviewed_regional_trial_pilot(pilot_brand,actor,pilot_id,pilot_expires,'unauthorized')
    is distinct from 'operator_unavailable' then raise exception 'Unapproved actor could grant pilot'; end if;
  if public.grant_reviewed_regional_trial_pilot(pilot_brand,operator_id,pilot_id,pilot_expires,'recorded synthetic fixture')
    is distinct from 'granted' then raise exception 'Authorized pilot grant failed'; end if;
  if public.grant_reviewed_regional_trial_pilot(pilot_brand,operator_id,pilot_id,pilot_expires,'recorded synthetic fixture')
    is distinct from 'already_granted' then raise exception 'Authorized pilot re-granted or lost original grant'; end if;
  if not exists (select from teviq_billing_private.regional_trials where id=pilot_id and currency='INR'
    and token_cap=500000 and cost_cap_microrupees=30000000 and source='manual_pilot')
  then raise exception 'Pilot defaults or market changed'; end if;

  if teviq_billing_private.set_regional_meta_runtime_scope(brand,contract_id,'enabled','fixture:trial-regional') is distinct from 'assigned'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      brand,install_id,1,actor,origin,'issuer.trialfixture','review:trial'
    ) is distinct from 'registered'
  then raise exception 'Failed to establish trusted Website trial fixture'; end if;

  for i in 1..4 loop
    session_fp := decode(repeat(lpad(i::text,2,'0'),32),'hex');
    proof := sha256(convert_to(i::text,'UTF8'));
    if teviq_billing_private.record_verified_regional_website_bootstrap(
      brand,install_id,1,origin,'issuer.trialfixture',gen_random_uuid(),clock_timestamp()+interval '1 minute',session_fp,proof
    ) is distinct from 'recorded' then raise exception 'Could not verify fixture issuer %',i; end if;
    ops := array_append(ops,(teviq_billing_private.bind_regional_website_widget_operation(
      brand,install_id,1,origin,3,session_fp,'widget_'||gen_random_uuid(),clock_timestamp()+interval '5 minutes',
      gen_random_uuid(),repeat('a',64),proof
    )->>'id')::uuid);
  end loop;
  insert into public.groq_list_rate_versions
    (model,applies_from,applies_until,input_picousd,cached_input_picousd,output_picousd,source_url)
  values (model,clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour',1000000,500000,3000000,
    'https://console.groq.com/docs/model/trial-fixture');
  outcome := teviq_billing_private.begin_regional_website_funded_call(brand,ops[1],first_fp,model,100,1000000);
  if outcome->>'status' is distinct from 'pricing_unavailable'
  then raise exception 'An admission succeeded without reviewed exchange pricing: %',outcome; end if;
  insert into teviq_billing_private.regional_trial_fx_rates
    values (clock_timestamp()-interval '1 hour',clock_timestamp()+interval '1 hour',100,'synthetic-trial-test-fx');

  if teviq_billing_private.begin_regional_website_funded_call(brand,ops[1],last_fp,model,100,1000000)->>'status'
    is distinct from 'routing_unavailable'
  then raise exception 'The wrong Website session could claim trial funding'; end if;
  outcome := teviq_billing_private.begin_regional_website_funded_call(brand,ops[1],first_fp,model,100,1000000);
  dispatch := (outcome->>'dispatchId')::uuid;
  if dispatch is null or not exists (
    select from teviq_billing_private.regional_trial_holds
    where reservation_id=ops[1] and trial_id=trial.id and max_tokens=100 and held_cost_microrupees=30000
  ) or teviq_billing_private.begin_regional_website_funded_call(brand,ops[1],first_fp,model,100,1000000)->>'status'
    is distinct from 'recover_only'
  then raise exception 'First reservation did not hold worst-case cost or did twice: %',outcome; end if;

  if teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[2],decode(repeat('02',32),'hex'),model,100000,1000000
    )->>'status' is distinct from 'trial_cost_cap'
    or teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[2],decode(repeat('02',32),'hex'),model,499950,1000000
    )->>'status' is distinct from 'trial_token_cap'
    or teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[2],decode(repeat('02',32),'hex'),model,2,101
    )->>'status' is distinct from 'global_limit'
  then raise exception 'Outstanding cost, tokens or shared budget did not cap the next request'; end if;

  outcome := teviq_billing_private.finalize_regional_website_groq_reply(
    brand,ops[1],first_fp,dispatch,'req_trialAmbiguous',null,502,null,null,null,null,null,'An unproven response'
  );
  if outcome->>'receiptState' is distinct from 'recovery_required'
    or teviq_billing_private.publish_regional_website_reply(brand,ops[1],first_fp,dispatch,'An unproven response')
       is distinct from 'publication_unavailable'
  then raise exception 'Ambiguous provider usage was refunded or published'; end if;

  outcome := teviq_billing_private.finalize_regional_website_groq_reply(
    brand,ops[1],first_fp,dispatch,'req_trialSuccess','chatcmpl-trialSuccess',200,30,10,40,model,10,'Your trial is active.'
  );
  if outcome is distinct from '{"receiptState":"recorded","replyState":"bound","settlementState":"settled"}'::jsonb
    or not exists (select from teviq_billing_private.regional_trial_holds
      where reservation_id=ops[1] and actual_tokens=40 and actual_cost_microrupees=5500)
    or teviq_billing_private.finalize_regional_website_groq_reply(
      brand,ops[1],first_fp,dispatch,'req_trialSuccess','chatcmpl-trialSuccess',200,30,10,40,model,10,'Changed reply'
    )->>'replyState' is distinct from 'reply_conflict'
    or teviq_billing_private.publish_regional_website_reply(brand,ops[1],first_fp,dispatch,'Your trial is active.')
      is distinct from 'published'
    or teviq_billing_private.read_regional_website_cached_reply(brand,ops[1],first_fp)#>>'{body,reply}'
      is distinct from 'Your trial is active.'
  then raise exception 'Exact settlement/replay or Website reply proof failed: %',outcome; end if;

  outcome := teviq_billing_private.begin_regional_website_funded_call(brand,ops[4],last_fp,model,100,1000000);
  last_dispatch := (outcome->>'dispatchId')::uuid;
  if last_dispatch is null then raise exception 'Second fixture reservation failed: %',outcome; end if;
  if teviq_billing_private.finalize_regional_website_groq_reply(
    brand,ops[4],last_fp,last_dispatch,'req_trialSuccess','chatcmpl-trialSuccess',200,30,10,40,model,10,'Duplicate identity'
    )->>'receiptState' is distinct from 'receipt_conflict'
  then raise exception 'Same provider receipt settled a second operation'; end if;

  update teviq_billing_private.regional_paid_mandate_reviews set withdrawn_at=clock_timestamp() where id=review_id;
  if teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[3],decode(repeat('03',32),'hex'),model,100,1000000
    )->>'status' is distinct from 'trial_unavailable'
    or teviq_billing_private.read_regional_website_cached_reply(brand,ops[1],first_fp)->>'state' is distinct from 'unavailable'
  then raise exception 'Withdrawn mandate review admitted work or delivered cached content'; end if;
  update teviq_billing_private.regional_paid_mandate_reviews set withdrawn_at=null where id=review_id;

  update teviq_billing_private.regional_trials set suspended_at=clock_timestamp() where id=trial.id;
  if teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[3],decode(repeat('03',32),'hex'),model,100,1000000
    )->>'status' is distinct from 'trial_unavailable'
    or teviq_billing_private.read_regional_website_cached_reply(brand,ops[1],first_fp)->>'state' is distinct from 'unavailable'
  then raise exception 'Suspended trial admitted work or delivered cached content'; end if;
  update teviq_billing_private.regional_trials
    set suspended_at=null,expires_at=clock_timestamp()-interval '1 second' where id=trial.id;
  if teviq_billing_private.begin_regional_website_funded_call(
      brand,ops[3],decode(repeat('03',32),'hex'),model,100,1000000
    )->>'status' is distinct from 'trial_unavailable'
  then raise exception 'Expired trial admitted more work'; end if;
end;
$trial$;
