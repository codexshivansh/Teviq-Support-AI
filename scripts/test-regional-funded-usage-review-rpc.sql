-- Run after the private funded-usage review fixture on the disposable database.
do $regional_review_service_role$
<<fixture>>
declare
  brand constant text := 'regional-admission-native';
  actor constant text := 'user_RegionalReviewPlatformOwner';
  staff constant text := 'user_RegionalReviewTechnicalAdmin';
  scope_id constant uuid := 'beef0000-0000-4000-8000-000000000151';
  signature constant text := 'public.read_platform_regional_funded_usage_review(text,text,timestamptz,uuid,boolean)';
  expected jsonb;
  audit_count bigint;
  expected_expiry timestamptz := statement_timestamp()+interval '1 hour';
begin
  if not has_function_privilege('service_role',signature,'execute')
    or has_function_privilege('anon',signature,'execute')
    or has_function_privilege('authenticated',signature,'execute')
  then raise exception 'Unexpected regional funded usage review RPC privileges'; end if;

  update public.platform_team_workspace_scopes scope
  set granted_at=statement_timestamp(), expires_at=expected_expiry, revoked_at=null
  where scope.id=scope_id;
  expected := teviq_billing_private.read_regional_funded_usage_review(actor,brand,null,null);
  if expected is null then raise exception 'Could not restore funded review fixture scope'; end if;

  select count(*) into audit_count from public.platform_team_workspace_access_audit
    where actor_user_id=actor and brand_id=brand and action='workspace.funded_usage_review.read';
  set local role service_role;
  if public.read_platform_regional_funded_usage_review(actor,brand,null,null,false) is distinct from expected
    or (public.read_platform_regional_funded_usage_review(actor,brand,null,null,true)#>>'{}')::timestamptz
      is distinct from expected_expiry
    or public.read_platform_regional_funded_usage_review(staff,brand,null,null,true) is not null
    or public.read_platform_regional_funded_usage_review(actor,'regional-review-other',null,null,true) is not null
    or public.read_platform_regional_funded_usage_review(actor,brand,now(),scope_id,true) is not null
  then raise exception 'Unexpected service-role funded review projection or final authority'; end if;
  reset role;

  if (select count(*) from public.platform_team_workspace_access_audit
    where actor_user_id=actor and actor_role='platform_owner' and brand_id=brand
      and platform_team_workspace_access_audit.scope_id=fixture.scope_id
      and action='workspace.funded_usage_review.read')<>audit_count+1
  then raise exception 'Final regional authority did not audit the exact Platform Owner and grant'; end if;

  update public.platform_team_workspace_scopes scope
  set granted_at=statement_timestamp()-interval '1 hour', expires_at=statement_timestamp()-interval '1 minute'
  where scope.id=scope_id;
  if public.read_platform_regional_funded_usage_review(actor,brand,null,null,true) is not null
  then raise exception 'An expired scope passed final review authority'; end if;

  update public.platform_team_workspace_scopes scope
  set expires_at=expected_expiry, revoked_at=statement_timestamp() where scope.id=scope_id;
  if public.read_platform_regional_funded_usage_review(actor,brand,null,null,true) is not null
  then raise exception 'A revoked scope passed final review authority'; end if;
end;
$regional_review_service_role$;
