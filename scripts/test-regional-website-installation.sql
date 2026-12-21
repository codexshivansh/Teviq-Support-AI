insert into public.brands values ('site-a',true),('site-b',true),('teviq',true);
insert into public.client_workspace_owners(owner_user_id,brand_id) values ('owner-a','site-a'),('owner-b','site-b');

do $website_installation$
declare
  install constant uuid := 'ea000000-0000-4000-8000-000000000001';
  origin constant text := 'https://shop.example.test';
  alternate constant text := 'https://support.example.test:8443';
  issuer constant text := 'issuer.v1';
  session_fp constant bytea := decode(repeat('ab',32),'hex');
  one constant bytea := decode(repeat('01',32),'hex');
  two constant bytea := decode(repeat('02',32),'hex');
  three constant bytea := decode(repeat('03',32),'hex');
  four constant bytea := decode(repeat('04',32),'hex');
  event_id constant uuid := 'ea000000-0000-4000-8000-000000000010';
  scope_name text;
  invalid_origin text;
  verified jsonb;
  expires timestamptz;
begin
  foreach scope_name in array array['anon','authenticated','service_role'] loop
    if has_table_privilege(scope_name,'teviq_billing_private.regional_website_bootstrap_proofs','select,insert,update,delete')
      or has_function_privilege(scope_name,
        'teviq_billing_private.record_verified_regional_website_bootstrap(text,uuid,integer,text,text,uuid,timestamptz,bytea,bytea)','execute')
      or has_function_privilege(scope_name,
        'teviq_billing_private.consume_regional_website_bootstrap(text,uuid,integer,text,bytea,bytea)','execute')
    then raise exception 'A public role can access private Website bootstrap authority'; end if;
  end loop;

  foreach invalid_origin in array array[null,'null','http://shop.example.test','https://SHOP.example.test',
    'https://shop.example.test:443','https://shop.example.test:08443','https://shop.example.test:65536',
    'https://shop.example.test.','https://shop.example.test/','https://shop.example.test/?x=y',
    'https://shop.example.test#x','https://shop.example.test@foreign.example.test','https://localhost',
    'https://127.0.0.1',E'https://shop.example.test\n','https://shöp.example.test']
  loop
    if teviq_billing_private.is_canonical_regional_website_origin(invalid_origin)
      or teviq_billing_private.register_reviewed_regional_website_installation(
        'site-a',install,1,'owner-a',invalid_origin,issuer,'review:website-1') is distinct from 'installation_unavailable'
    then raise exception 'Noncanonical origin was accepted: %',invalid_origin; end if;
  end loop;

  if teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,1,'owner-b',origin,issuer,'review:website-1') is distinct from 'installation_unavailable'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,1,'owner-a',origin,issuer,'review:website-1') is distinct from 'registered'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,1,'owner-a',origin,issuer,'review:website-1') is distinct from 'already_registered'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      'site-b',install,1,'owner-b',origin,issuer,'review:website-1') is distinct from 'installation_unavailable'
    or teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,3,'owner-a',alternate,issuer,'review:website-3') is distinct from 'revision_conflict'
  then raise exception 'Installation ownership, namespace or revision check failed'; end if;

  expires := clock_timestamp()+interval '30 seconds';
  if teviq_billing_private.record_verified_regional_website_bootstrap(
      'site-a',install,1,origin,'unexpected.issuer',event_id,expires,session_fp,one) is distinct from 'proof_unavailable'
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,origin,session_fp,one) is not null
    or teviq_billing_private.record_verified_regional_website_bootstrap(
      'site-a',install,1,origin,issuer,event_id,expires,session_fp,one) is distinct from 'recorded'
    or teviq_billing_private.record_verified_regional_website_bootstrap(
      'site-a',install,1,origin,issuer,event_id,expires,session_fp,two) is distinct from 'proof_conflict'
  then raise exception 'Bootstrap issuer, exact proof record or replay conflict failed'; end if;

  if (select expires_at from teviq_billing_private.regional_website_bootstrap_proofs where proof_digest=one)
      is distinct from expires
    or teviq_billing_private.consume_regional_website_bootstrap('site-b',install,1,origin,session_fp,one) is not null
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,alternate,session_fp,one) is not null
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,origin,two,one) is not null
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,2,origin,session_fp,one) is not null
  then raise exception 'Bootstrap proof identity, deadline or scope failed'; end if;

  verified := teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,origin,session_fp,one);
  if not coalesce(verified @> jsonb_build_object('brandId','site-a','installationId',install,'revision',1,
      'approvedOrigin',origin),false)
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,origin,session_fp,one) is not null
  then raise exception 'Exact bootstrap consumption or replay fence failed'; end if;

  if teviq_billing_private.record_verified_regional_website_bootstrap('site-a',install,1,origin,issuer,gen_random_uuid(),
      clock_timestamp()+interval '1 day',session_fp,two) is distinct from 'recorded'
  then raise exception 'Unable to record the rotation fixture proof'; end if;

  if not exists (select from teviq_billing_private.regional_website_bootstrap_proofs
      where proof_digest=two and expires_at-issued_at=interval '2 minutes')
    or teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,2,'owner-a',alternate,issuer,'review:website-2') is distinct from 'registered'
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,1,origin,session_fp,two) is not null
    or teviq_billing_private.record_verified_regional_website_bootstrap('site-a',install,2,alternate,issuer,gen_random_uuid(),
      clock_timestamp()+interval '2 minutes',session_fp,three) is distinct from 'recorded'
    or not teviq_billing_private.revoke_regional_website_installation('site-a',install,2,'owner-a','review:revoked')
    or teviq_billing_private.consume_regional_website_bootstrap('site-a',install,2,alternate,session_fp,three) is not null
  then raise exception 'Revision rotation, revocation or TTL bound failed'; end if;

  if teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,3,'owner-a',origin,issuer,'review:website-3') is distinct from 'registered'
  then raise exception 'Failed to install the current reviewed revision'; end if;
  insert into teviq_billing_private.regional_website_bootstrap_proofs values (four,install,3,issuer,gen_random_uuid(),
    session_fp,clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute',null);
  if teviq_billing_private.consume_regional_website_bootstrap('site-a',install,3,origin,session_fp,four) is not null
  then raise exception 'Expired bootstrap was consumed'; end if;

  update public.client_workspace_owners set owner_user_id='owner-successor' where brand_id='site-a';
  update public.client_workspace_owners set owner_user_id='owner-a' where brand_id='site-a';
  if teviq_billing_private.lock_regional_website_installation('site-a',install,3,origin) is not null
    or not exists (select from teviq_billing_private.regional_website_installation_revisions
      where installation_id=install and revision=3 and revocation_reference='workspace_owner_changed')
  then raise exception 'An ownership round trip restored a retired install'; end if;

  if teviq_billing_private.register_reviewed_regional_website_installation(
      'site-a',install,4,'owner-a',origin,issuer,'review:website-4') is distinct from 'registered'
    or teviq_billing_private.record_verified_regional_website_bootstrap('site-a',install,4,origin,issuer,gen_random_uuid(),
      clock_timestamp()+interval '2 minutes',session_fp,decode(repeat('05',32),'hex')) is distinct from 'recorded'
  then raise exception 'Failed to seed an exact proof for contention'; end if;
end;
$website_installation$;
