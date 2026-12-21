-- Synthetic output of a trusted verifier. The isolated Node fixture separately
-- validates exact v3 signatures, scope and fingerprint generation.
insert into public.brands values ('site-a',true),('site-b',true);
insert into public.client_workspace_owners(owner_user_id,brand_id) values ('owner-a','site-a'),('owner-b','site-b');
create table public.website_test_session(expires_at timestamptz not null);
insert into public.website_test_session values (date_trunc('second',clock_timestamp())+interval '1 hour');

do $website_operations$
declare
  brand constant text := 'site-a';
  install constant uuid := 'ea000000-0000-4000-8000-000000000001';
  origin constant text := 'https://shop.example.test';
  customer constant text := 'widget_ea000000-0000-4000-8000-000000000001';
  legacy_customer constant text := 'widget_ea000000-0000-4000-8000-000000000002';
  request constant uuid := 'ea000000-0000-4000-8000-000000000003';
  request_fp constant text := repeat('9',64);
  session_fp constant bytea := decode(repeat('ab',32),'hex');
  first_proof constant bytea := decode(repeat('01',32),'hex');
  next_proof constant bytea := decode(repeat('05',32),'hex');
  legacy_op uuid;
  operation uuid;
  expiry timestamptz;
  result jsonb;
begin
  select expires_at into strict expiry from public.website_test_session;
  if has_function_privilege('service_role',
      'teviq_billing_private.bind_regional_website_widget_operation(text,uuid,integer,text,integer,bytea,text,timestamptz,uuid,text,bytea)',
      'execute') or has_table_privilege('authenticated','teviq_billing_private.regional_website_widget_operations','select')
  then raise exception 'Private v3 binding became directly app-callable'; end if;

  if teviq_billing_private.register_reviewed_regional_website_installation(
      brand,install,1,'owner-a',origin,'issuer.v1','review:website-1') is distinct from 'registered'
    or teviq_billing_private.record_verified_regional_website_bootstrap(brand,install,1,origin,'issuer.v1',
      gen_random_uuid(),clock_timestamp()+interval '2 minutes',session_fp,first_proof) is distinct from 'recorded'
  then raise exception 'Failed to establish exact signed bootstrap fixture'; end if;

  legacy_op := (public.claim_widget_chat_operation(brand,legacy_customer,request,request_fp,expiry)->>'id')::uuid;
  if legacy_op is null or not public.finish_widget_chat_operation(legacy_op,brand,legacy_customer,'{"reply":"old"}',200)
  then raise exception 'Legacy replay fixture could not complete'; end if;

  begin
    if public.claim_widget_chat_operation(brand,customer,request,request_fp,expiry)->>'state' is distinct from 'started'
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,first_proof)->>'state' is distinct from 'conflict'
    then raise exception 'An existing legacy operation was converted to regional'; end if;

    if not exists (select from teviq_billing_private.regional_website_bootstrap_proofs
      where proof_digest=first_proof and consumed_at is null)
    then raise exception 'A legacy conflict consumed the bootstrap proof'; end if;
    raise exception using errcode='RWO02',message='restore_legacy_collision_fixture';
  exception when sqlstate 'RWO02' then null;
  end;

  if teviq_billing_private.bind_regional_website_widget_operation(
      brand,install,1,origin,1,session_fp,customer,expiry,request,request_fp,first_proof)->>'state' is distinct from 'unavailable'
    or teviq_billing_private.bind_regional_website_widget_operation(
      'site-b',install,1,origin,3,session_fp,customer,expiry,request,request_fp,first_proof)->>'state' is distinct from 'unavailable'
    or teviq_billing_private.bind_regional_website_widget_operation(
      brand,install,1,origin||'/',3,session_fp,customer,expiry,request,request_fp,first_proof)->>'state' is distinct from 'unavailable'
    or teviq_billing_private.bind_regional_website_widget_operation(
      brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,null)->>'state' is distinct from 'unavailable'
  then raise exception 'An unbound version, origin, workspace or proof was accepted'; end if;

  begin
    result := teviq_billing_private.bind_regional_website_widget_operation(
      brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,first_proof);
    operation := (result->>'id')::uuid;
    if result->>'state' is distinct from 'started' or operation is null
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,null)
        is distinct from jsonb_build_object('state','recover_only','id',operation)
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,first_proof)->>'state' is distinct from 'unavailable'
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,repeat('8',64),null)->>'state' is distinct from 'conflict'
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,gen_random_uuid(),request_fp,null)->>'state'
          is distinct from 'unavailable'
      or public.claim_widget_chat_operation(brand,customer,request,request_fp,expiry)->>'state' is distinct from 'unavailable'
      or public.finish_widget_chat_operation(operation,brand,customer,'{"reply":"wrong lane"}',200)
      or public.claim_widget_chat_operation(brand,legacy_customer,request,request_fp,expiry)
        is distinct from '{"state":"completed","status":200,"body":{"reply":"old"}}'::jsonb
    then raise exception 'Exact replay, v3 isolation or existing completed replay failed'; end if;

    if not exists (select from teviq_billing_private.regional_website_bootstrap_proofs
      where proof_digest=first_proof and consumed_at is not null and session_fingerprint is null)
      or not teviq_billing_private.revoke_regional_website_installation(brand,install,1,'owner-a','review:revoked')
      or teviq_billing_private.bind_regional_website_widget_operation(
        brand,install,1,origin,3,session_fp,customer,expiry,request,request_fp,null)->>'state' is distinct from 'unavailable'
    then raise exception 'Consumed fingerprint retention or current installation check failed'; end if;
    raise exception using errcode='RWO02',message='restore_bound_operation_fixture';
  exception when sqlstate 'RWO02' then null;
  end;

  if teviq_billing_private.register_reviewed_regional_website_installation(
      brand,install,2,'owner-a',origin,'issuer.v1','review:website-2') is distinct from 'registered'
    or teviq_billing_private.record_verified_regional_website_bootstrap(brand,install,2,origin,'issuer.v1',
      gen_random_uuid(),clock_timestamp()+interval '2 minutes',session_fp,next_proof) is distinct from 'recorded'
  then raise exception 'Failed to seed current proof contention fixture'; end if;
end;
$website_operations$;
