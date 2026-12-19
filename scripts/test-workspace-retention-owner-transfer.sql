do $$
declare
  brand text := 'qa-retention-owner-' || gen_random_uuid();
  empty_brand text := brand || '-empty';
  payer text := brand || '-payer';
  successor text := brand || '-owner';
  stranger text := brand || '-stranger';
  started_at timestamptz := date_trunc('second', now()) - interval '5 days';
  ended_at timestamptz := started_at + interval '72 hours';
  expected jsonb := jsonb_build_object('retention', jsonb_build_object(
    'status','retained','accessEndedAt',ended_at,'retainUntil',ended_at+interval '2160 hours'));
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Retention transfer QA','fashion','English',true),(empty_brand,'No billing QA','fashion','English',true);
  insert into public.client_workspace_owners(brand_id,owner_user_id,provisioned_by_user_id)
  values (brand,payer,brand || '-provisioner'),(empty_brand,successor,empty_brand || '-provisioner');
  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_status,amount_paise,currency,
    features,max_calls_per_day,max_tokens_per_day,consent_version,trial_started_at,trial_ends_at,access_started_at)
  values (gen_random_uuid(),brand,payer,'starter-test-v1','fixture','completed',99900,'INR','["widget"]',30,30000,'fixture',
    started_at,started_at+interval '78 hours',started_at);
  insert into public.ai_trial_limits(brand_id,enabled,access_mode,starts_at,ends_at)
  values (brand,false,'trial',started_at,ended_at);
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,successor,'admin','active');

  set local role service_role;
  if public.read_workspace_retention_for_owner(brand,payer) is distinct from expected
     or public.read_workspace_retention_for_owner(brand,successor) is not null
     or public.read_workspace_retention_for_owner(brand,stranger) is not null
     or public.read_workspace_retention_for_owner(empty_brand,successor) is distinct from '{"retention":null}'::jsonb
  then raise exception 'Initial owner and exact-workspace retention authorization did not agree'; end if;
  reset role;

  update public.client_workspace_owners set owner_user_id=successor where brand_id=brand;
  insert into public.workspace_team_members(brand_id,user_id,role,status)
  values (brand,payer,'admin','active');
  set local role service_role;
  if public.read_workspace_retention_for_owner(brand,successor) is distinct from expected
     or public.read_workspace_retention_for_owner(brand,payer) is not null
     or public.workspace_retention_preview(brand,payer) is distinct from (expected->'retention')
     or public.workspace_retention_preview(brand,successor) is not null
  then raise exception 'Retention visibility did not follow current ownership while preserving legacy payer scope'; end if;
  reset role;

  update public.billing_subscriptions set review_required=true where brand_id=brand;
  if public.read_workspace_retention_for_owner(brand,successor)
     is distinct from '{"retention":{"status":"needs_review"}}'::jsonb
  then raise exception 'Ownership transfer bypassed the existing retention review hold'; end if;
  update public.brands set is_active=false where id=brand;
  if public.read_workspace_retention_for_owner(brand,successor) is not null
     or (select owner_user_id from public.billing_subscriptions where brand_id=brand) is distinct from payer
  then raise exception 'Inactive workspace remained visible or original payer attribution changed'; end if;

  if has_function_privilege('anon','public.read_workspace_retention_for_owner(text,text)','execute')
     or has_function_privilege('authenticated','public.read_workspace_retention_for_owner(text,text)','execute')
     or not has_function_privilege('service_role','public.read_workspace_retention_for_owner(text,text)','execute')
  then raise exception 'Retention preview must be server-only'; end if;
end $$;
