-- Run only on disposable native PostgreSQL after the reviewed contract
-- fixtures. The caller wraps all fixtures and this migration in a rollback.
do $website_qa_market$
declare
  brand constant text := 'teviq-billing-qa-a1a1a1a1a1a1';
  actor constant text := 'user_RegionalWebsiteQaTest';
  operator_id constant text := 'user_RegionalContractVerifier';
  business uuid := gen_random_uuid();
  step text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language)
    values (brand,'Isolated Website relay fixture','Software','English');
  insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values (actor,brand,actor);
  insert into public.billing_verified_businesses(id) values (business);
  insert into public.billing_verified_business_workspaces(brand_id,business_id) values (brand,business);
  step := teviq_billing_private.bind_reviewed_workspace_billing_country(
    brand,business,actor,operator_id,'IN','india-billing-country-v1','fixture:website-qa');
  if step is distinct from 'bound' then raise exception 'QA country fixture failed: %',step; end if;
end;
$website_qa_market$;

do $website_qa$
declare
  brand constant text := 'teviq-billing-qa-a1a1a1a1a1a1';
  actor constant text := 'user_RegionalWebsiteQaTest';
  operator_id constant text := 'user_RegionalContractVerifier';
  origin constant text := 'https://teviq-in-git-staging-teviq-ai.vercel.app';
  issuer constant text := 'teviq-website-qa-issuer';
  qa_model constant text := 'openai/gpt-oss-20b';
  reply constant text := 'Use the verified seven-day return window.';
  contract uuid := gen_random_uuid();
  installation uuid := gen_random_uuid();
  pilot uuid := gen_random_uuid();
  event_id uuid;
  session_digest bytea;
  bootstrap_digest bytea;
  ceiling integer := 1000;
  scope_expiry timestamptz;
  vendor_expiry timestamptz;
  customer text := 'widget_'||gen_random_uuid();
  op uuid;
  dispatch uuid;
  snapshot jsonb;
  received jsonb;
  step text;
  report jsonb;
  report_day date := (clock_timestamp() at time zone 'Asia/Kolkata')::date;
begin
  if has_function_privilege('anon','public.read_isolated_website_qa_usage(text,text,date,date)','execute')
    or has_function_privilege('authenticated','public.begin_isolated_website_qa_call(text,bytea,uuid,text,integer,integer)','execute')
    or not has_function_privilege('service_role','public.read_isolated_website_qa_usage(text,text,date,date)','execute')
  then raise exception 'QA relay ACL mismatch'; end if;

  step := public.reserve_reviewed_regional_credit_contract(brand,actor,contract,pg_temp.regional_contract_fixture('india'));
  if step is distinct from 'reserved' then raise exception 'QA contract fixture failed: %',step; end if;
  step := public.grant_reviewed_regional_trial_pilot(brand,operator_id,pilot,clock_timestamp()+interval '1 hour','fixture:website-qa');
  if step is distinct from 'granted' then raise exception 'QA pilot fixture failed: %',step; end if;
  step := teviq_billing_private.set_regional_meta_runtime_scope(brand,contract,'enabled','fixture:website-qa');
  if step is distinct from 'assigned' then raise exception 'QA runtime fixture failed: %',step; end if;
  step := teviq_billing_private.register_reviewed_regional_website_installation(
    brand,installation,1,actor,origin,issuer,'fixture:website-qa');
  if step is distinct from 'registered' then raise exception 'QA installation fixture failed: %',step; end if;

  if not exists (select from public.groq_list_rate_versions where groq_list_rate_versions.model=qa_model
    and clock_timestamp()>=applies_from and clock_timestamp()<applies_until) then
    insert into public.groq_list_rate_versions
      (model,applies_from,applies_until,input_picousd,cached_input_picousd,output_picousd,source_url)
    values (qa_model,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour',170000,85000,360000,
      'https://console.groq.com/docs/model/openai/gpt-oss-20b');
  end if;
  insert into teviq_billing_private.regional_trial_fx_rates(valid_from,valid_until,usd_to_inr,evidence_reference)
  values (clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour',92.8311,'fixture:website-qa-fx');

  for i in 1..11 loop
    if i>2 then customer := 'widget_'||gen_random_uuid(); end if;
    event_id := gen_random_uuid();
    session_digest := sha256(convert_to('session-'||i,'UTF8'));
    bootstrap_digest := sha256(convert_to('proof-'||i,'UTF8'));
    scope_expiry := clock_timestamp()+interval '10 minutes';
    vendor_expiry := clock_timestamp()+interval '60 seconds';
    if public.claim_isolated_website_qa_operation(brand,session_digest,issuer,installation,1,'https://wrong.example',
      event_id,vendor_expiry,customer,scope_expiry,repeat('a',64),bootstrap_digest)->>'state' is distinct from 'unavailable'
    then raise exception 'Wrong site consumed a proof'; end if;
    snapshot := public.claim_isolated_website_qa_operation(brand,session_digest,issuer,installation,1,origin,
      event_id,vendor_expiry,customer,scope_expiry,repeat('a',64),bootstrap_digest);
    op := (snapshot->>'id')::uuid;
    if snapshot->>'state' is distinct from 'started' or op is null
      or public.claim_isolated_website_qa_operation(brand,session_digest,issuer,installation,1,origin,
        event_id,vendor_expiry,customer,scope_expiry,repeat('a',64),bootstrap_digest)->>'state' is distinct from 'recover_only'
      or public.claim_isolated_website_qa_operation(brand,session_digest,issuer,installation,1,origin,
        event_id,vendor_expiry,customer,scope_expiry,repeat('b',64),bootstrap_digest)->>'state' is distinct from 'conflict'
    then raise exception 'QA bootstrap replay or mutation succeeded'; end if;
    snapshot := public.begin_isolated_website_qa_call(brand,session_digest,op,qa_model,ceiling,100000);
    dispatch := (snapshot->>'dispatchId')::uuid;
    if snapshot->>'status' is distinct from 'claimed' or dispatch is null
      or public.begin_isolated_website_qa_call(brand,session_digest,op,qa_model,ceiling,100000)->>'status' is distinct from 'recover_only'
      or public.publish_isolated_website_qa_reply(brand,session_digest,op,dispatch,reply) is distinct from 'publication_unavailable'
    then raise exception 'QA admission or pre-settlement publication fence failed: %',snapshot; end if;
    received := public.finish_isolated_website_qa_call(brand,session_digest,op,dispatch,
      'req_WebsiteQa' || i,'chatcmpl-WebsiteQa' || i,200,25,20,45,qa_model,0,reply);
    if (received->>'settlementState',received->>'replyState') is distinct from ('settled','bound')
      or public.publish_isolated_website_qa_reply(brand,session_digest,op,dispatch,reply) is distinct from 'published'
      or public.read_isolated_website_qa_reply(brand,session_digest,op)->'body'->>'reply' is distinct from reply
    then raise exception 'QA verified receipt, settlement or publication failed: %',received; end if;
    insert into public.chat_logs(id,brand_id,customer_id,channel,source,reply)
      values(op,brand,customer,'widget','groq',reply);
    if i=1 then
      report := public.read_isolated_website_qa_usage(brand,actor,report_day,report_day);
      if (report->>'matchedCredits',report->>'aiConversations',report->>'sampleStatus')
          is distinct from ('0.045','1','insufficient') or report->>'averageCredits' is not null
      then raise exception 'QA exact credits or minimum sample failed: %',report; end if;
    end if;
  end loop;
  report := public.read_isolated_website_qa_usage(brand,actor,report_day,report_day);
  if (report->>'consumedCredits',report->>'matchedCredits',report->>'aiConversations',report->>'aiReplies',
      report->>'averageCredits',report->>'sampleStatus') is distinct from ('0.495','0.495','10','11','0.05','measured')
    or public.read_isolated_website_qa_usage(brand,'user_RegionalContractindia',report_day,report_day) is not null
    or not exists (
      select from teviq_billing_private.regional_trial_holds held
      where held.trial_id=pilot and held.reservation_id=op and held.actual_tokens=45 and held.actual_cost_microrupees>0
    )
  then raise exception 'QA average, cost evidence or tenant boundary mismatch: %',report; end if;
  if not teviq_billing_private.revoke_regional_website_installation(brand,installation,1,actor,'fixture:revoke')
    or public.read_isolated_website_qa_reply(brand,session_digest,op)->>'state' is distinct from 'unavailable'
  then raise exception 'QA revoked installation could still deliver'; end if;
  raise notice 'Website QA exact opaque operation, single dispatch, measured credits, cost settlement, and owner isolation verified.';
end;
$website_qa$;
