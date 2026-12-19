-- Run inside an isolated staging rollback transaction.
do $$
declare
  brand text := 'qa-platform-shopify-' || gen_random_uuid();
  other_brand text := brand || '-other';
  owner_id text := brand || '-owner';
  technical_id text := brand || '-technical';
  staff_roles text[] := array['cofounder_admin', 'operations_manager', 'support_staff'];
  staff_role text;
  payload jsonb;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Shopify QA','fashion','English',true),
    (other_brand,'Disconnected QA','fashion','English',true);
  insert into public.shopify_connections(brand_id,shop_domain,access_token_encrypted,status,last_sync_error)
  values (brand,brand || '.myshopify.com','fixture-private-token','error','fixture-private-error');
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (technical_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  select brand || '-' || role,role,'active','fixture','fixture',now() from unnest(staff_roles) as role;
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  select user_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'
    from public.platform_team_members where verification_reference='fixture' and starts_with(user_id,brand || '-');
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (technical_id,other_brand,owner_id,'fixture',now(),now()+interval '1 hour');

  set local role service_role;
  payload := public.read_platform_workspace_setup_status(technical_id,brand);
  if (payload->>'shopifyStatus') is distinct from 'error'
    or payload::text like '%fixture-private%'
    or payload::text like '%.myshopify.com%'
    or (public.read_platform_workspace_setup_status(owner_id,brand)->>'shopifyStatus') is distinct from 'error'
    or (public.read_platform_workspace_setup_status(technical_id,other_brand)->>'shopifyStatus') is distinct from 'disconnected'
    or public.read_platform_workspace_setup_status(owner_id,other_brand) is not null
  then raise exception 'Shopify diagnostic leaked data or returned the wrong connection state'; end if;

  foreach staff_role in array staff_roles loop
    payload := public.read_platform_workspace_setup_status(brand || '-' || staff_role,brand);
    if payload is null or payload ? 'shopifyStatus'
    then raise exception 'Shopify diagnostic was not limited to the technical roles'; end if;
  end loop;
  reset role;

  update public.shopify_connections set status='active' where brand_id=brand;
  set local role service_role;
  if (public.read_platform_workspace_setup_status(technical_id,brand)->>'shopifyStatus') is distinct from 'active'
  then raise exception 'Existing active connections must report connected'; end if;
  reset role;
  update public.platform_team_workspace_scopes set revoked_at=now() where brand_id=brand and user_id=technical_id;
  set local role service_role;
  if public.read_platform_workspace_setup_status(technical_id,brand) is not null
  then raise exception 'A revoked grant still exposed Shopify status'; end if;
  reset role;

  if has_function_privilege('anon','public.read_platform_workspace_setup_status(text,text)','execute')
    or has_function_privilege('authenticated','public.read_platform_workspace_setup_status(text,text)','execute')
  then raise exception 'Platform setup RPC is accessible to a client role'; end if;
  if not exists (
    select from public.platform_team_workspace_access_audit
    where actor_user_id=technical_id and brand_id=brand and action='workspace.setup.read'
  ) then raise exception 'Scoped setup access was not audited'; end if;
end;
$$;
