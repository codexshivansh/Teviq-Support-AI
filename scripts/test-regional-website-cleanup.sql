insert into public.brands values ('site-a',true);
insert into public.client_workspace_owners(owner_user_id,brand_id) values ('owner-a','site-a');

do $website_cleanup$
declare
  install constant uuid := 'ea000000-0000-4000-8000-000000000001';
  origin constant text := 'https://shop.example.test';
  session_fp constant bytea := decode(repeat('ab',32),'hex');
  active_proof constant bytea := decode(repeat('03',32),'hex');
  observed_at constant timestamptz := clock_timestamp();
  active_operation uuid;
  legacy_operation uuid;
begin
  if teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,1,'owner-a',origin,'issuer.v1','review:cleanup') is distinct from 'registered'
    or teviq_billing_private.record_verified_regional_website_bootstrap(
      'site-a',install,1,origin,'issuer.v1',gen_random_uuid(),observed_at+interval '2 minutes',session_fp,active_proof)
      is distinct from 'recorded'
  then raise exception 'Failed to establish reviewed bootstrap fixture'; end if;

  insert into teviq_billing_private.regional_website_bootstrap_proofs(
    proof_digest,installation_id,revision,issuer_id,issuer_event_id,session_fingerprint,issued_at,expires_at
  ) values
    (decode(repeat('01',32),'hex'),install,1,'issuer.v1','ea000000-0000-4000-8000-000000000011',
      session_fp,observed_at-interval '2 minutes',observed_at-interval '1 minute'),
    (decode(repeat('02',32),'hex'),install,1,'issuer.v1','ea000000-0000-4000-8000-000000000012',
      session_fp,observed_at-interval '2 minutes',observed_at-interval '1 minute');

  insert into teviq_billing_private.widget_chat_operations(
    id,brand_id,customer_id,request_id,request_fingerprint,expires_at,regional_session_version
  ) values
    ('ea000000-0000-4000-8000-000000000021','site-a','widget_expired_regional',gen_random_uuid(),repeat('b',64),
      observed_at-interval '1 minute',3),
    ('ea000000-0000-4000-8000-000000000022','site-a','widget_expired_legacy',gen_random_uuid(),repeat('b',64),
      observed_at-interval '1 minute',null);
  insert into teviq_billing_private.regional_website_widget_operations(
    operation_id,installation_id,installation_revision,session_fingerprint,verified_at
  ) values ('ea000000-0000-4000-8000-000000000021',install,1,decode(repeat('ef',32),'hex'),observed_at-interval '1 hour');

  if teviq_billing_private.record_verified_regional_website_bootstrap(
      'site-a',install,1,origin,'issuer.v1',gen_random_uuid(),observed_at+interval '2 minutes',
      decode(repeat('cd',32),'hex'),decode(repeat('04',32),'hex')) is distinct from 'recorded'
  then raise exception 'Failed to establish live operation proof'; end if;
  active_operation := (teviq_billing_private.bind_regional_website_widget_operation(
    'site-a',install,1,origin,3,decode(repeat('cd',32),'hex'),'widget_ea000000-0000-4000-8000-000000000023',
    observed_at+interval '1 hour','ea000000-0000-4000-8000-000000000023',repeat('b',64),decode(repeat('04',32),'hex')
  )->>'id')::uuid;
  legacy_operation := (public.claim_widget_chat_operation(
    'site-a','widget_ea000000-0000-4000-8000-000000000024','ea000000-0000-4000-8000-000000000024',repeat('b',64),observed_at+interval '1 hour'
  )->>'id')::uuid;
  if active_operation is null or legacy_operation is null
    or not public.finish_widget_chat_operation(legacy_operation,'site-a','widget_ea000000-0000-4000-8000-000000000024','{"reply":"keep"}',200)
  then raise exception 'Unable to establish live legacy and regional operation fixtures'; end if;

  insert into teviq_billing_private.erased_widget_sessions(brand_id,customer_digest,expires_at)
  values ('site-a',decode(repeat('81',32),'hex'),observed_at-interval '1 minute'),
    ('site-a',decode(repeat('82',32),'hex'),observed_at+interval '1 hour');
end;
$website_cleanup$;
