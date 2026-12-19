do $$
declare
  brand text := 'qa-platform-usage-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  staff_id text := brand || '-staff';
  scope_id uuid := gen_random_uuid();
  cycle_id uuid := gen_random_uuid();
  other_cycle_id uuid := gen_random_uuid();
  old_at timestamptz := date_trunc('second', now()) - interval '10 minutes' + interval '123456 microseconds';
  last_id uuid := '612ff868-7467-4f6e-9ae0-000000000021';
  result jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Funded usage QA','fashion','English',true),
    (other_brand,'Other funded usage QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (staff_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (scope_id,owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),staff_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  insert into public.ai_usage_cycles(id,brand_id,period_start,period_end,included_allowance)
  values (cycle_id,brand,now()-interval '1 day',now()+interval '29 days',100000),
    (other_cycle_id,other_brand,now()-interval '1 day',now()+interval '29 days',100000);

  insert into public.ai_wallet_reservations
    (id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,credit_reserved_subpaise,
     rate_subpaise_per_million,status,created_at)
  select ('612ff868-7467-4f6e-9ae0-' || lpad(n::text,12,'0'))::uuid,
    brand,cycle_id,(array['widget','whatsapp','instagram'])[1+(n % 3)],'private model',3880,2880,
    9007199254740993,1000000,case when n % 2 = 0 then 'reserved' else 'unknown' end,old_at
  from generate_series(1,21) n;
  insert into public.ai_wallet_reservations
    (id,brand_id,cycle_id,channel,model,max_tokens,included_reserved,credit_reserved_subpaise,
     rate_subpaise_per_million,status,actual_tokens,created_at)
  values (gen_random_uuid(),brand,cycle_id,'widget','recent',100,100,0,1000000,'reserved',null,now()),
    (gen_random_uuid(),brand,cycle_id,'widget','settled',100,100,0,1000000,'settled',80,old_at),
    (gen_random_uuid(),other_brand,other_cycle_id,'widget','unscoped',100,100,0,1000000,'unknown',null,old_at);
  insert into public.ai_groq_request_receipts
    (reservation_id,provider_request_id,completion_id,http_status,prompt_tokens,completion_tokens,total_tokens)
  values (last_id,'rq_review_fixture','chatcmpl-review_fixture',200,120,60,180);

  set local role service_role;
  result := public.read_platform_funded_usage_review(owner_id,brand,null,null);
  if jsonb_array_length(result) is distinct from 21 or result->0->'receipt' is distinct from 'null'::jsonb
     or result->0->>'prepaidSubpaiseHeld' is distinct from '9007199254740993'
     or result->0 ? 'model'
     or result->20->>'id' is distinct from last_id::text
     or result->20->'receipt' is distinct from jsonb_build_object(
       'requestId','rq_review_fixture','completionId','chatcmpl-review_fixture','httpStatus',200,'recordedTokens',180)
  then raise exception 'Funded usage review lost data, precision or scope'; end if;
  if public.read_platform_funded_usage_review(owner_id,brand,old_at,(result->19->>'id')::uuid)
       is distinct from jsonb_build_array(result->20)
     or public.read_platform_funded_usage_review(owner_id,brand,old_at,last_id) is distinct from '[]'::jsonb
     or public.read_platform_funded_usage_review(owner_id,brand,old_at,null) is not null
     or public.read_platform_funded_usage_review(owner_id,other_brand,null,null) is not null
     or public.read_platform_funded_usage_review(staff_id,brand,null,null) is not null
  then raise exception 'Funded usage review scope or precise cursor failed'; end if;
  if not public.list_platform_team_audit(owner_id,null,null) @> jsonb_build_array(jsonb_build_object(
    'action','workspace.funded_usage_review.read','actorId',owner_id,'actorRole','platform_owner',
    'brandId',brand,'scopeId',scope_id))
  then raise exception 'Funded usage review was not audited'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where id=scope_id;
  if public.read_platform_funded_usage_review(owner_id,brand,null,null) is not null
     or (select count(*) from public.platform_team_workspace_access_audit
       where brand_id in (brand,other_brand) and action='workspace.funded_usage_review.read') <> 3
     or (select count(*) from public.ai_wallet_reservations where brand_id in (brand,other_brand)) <> 24
     or exists (select from public.ai_credit_ledger where brand_id in (brand,other_brand))
  then raise exception 'Revocation, audit filtering or read-only guarantee failed'; end if;
  if has_function_privilege('anon','public.read_platform_funded_usage_review(text,text,timestamptz,uuid)','execute')
     or has_function_privilege('authenticated','public.read_platform_funded_usage_review(text,text,timestamptz,uuid)','execute')
     or not has_function_privilege('service_role','public.read_platform_funded_usage_review(text,text,timestamptz,uuid)','execute')
  then raise exception 'Funded usage review RPC must be service-only'; end if;
end $$;
