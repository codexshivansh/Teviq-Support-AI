-- Run within an isolated staging rollback transaction.
do $$
declare
  a text := 'qa-directory-' || gen_random_uuid();
  b text := a || '-other';
  expired text := a || '-expired';
  future text := a || '-future';
  inactive text := a || '-inactive';
  actor text := a || '-member';
  other_actor text := a || '-other-member';
  requested text[] := array[a, b, expired, future, inactive, a];
  first_expiry timestamptz := now()+interval '1 hour';
  last_expiry timestamptz := now()+interval '2 hours';
begin
  insert into public.brands(id, brand_name, brand_category, support_language, is_active)
  select item.id, 'Workspace directory fixture', 'fashion', 'English', item.id <> inactive
  from unnest(requested[1:5]) as item(id);
  insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at)
  values (actor, 'technical_admin', 'active', 'fixture', 'fixture', now()),
         (other_actor, 'support_staff', 'active', 'fixture', 'fixture', now());
  insert into public.platform_team_workspace_scopes
    (user_id, brand_id, granted_by, evidence_reference, granted_at, expires_at)
  values (actor, a, 'fixture', 'fixture', now(), first_expiry),
         (actor, a, 'fixture', 'fixture', now(), last_expiry),
         (other_actor, b, 'fixture', 'fixture', now(), now()+interval '1 hour'),
         (actor, expired, 'fixture', 'fixture', now()-interval '1 hour', now()-interval '1 minute'),
         (actor, future, 'fixture', 'fixture', now()+interval '1 minute', now()+interval '1 hour'),
         (actor, inactive, 'fixture', 'fixture', now(), now()+interval '1 hour');

  set local role service_role;
  if public.revalidate_platform_workspace_directory(actor, requested) is distinct from array[a]
     or public.revalidate_platform_workspace_directory(other_actor, requested) is distinct from array[b]
     or public.revalidate_platform_workspace_directory(actor, array[inactive]) is distinct from array[]::text[]
     or public.revalidate_platform_workspace_directory(actor, array_fill(a, array[51])) is not null
  then raise exception 'Unexpected workspace directory scope'; end if;
  if public.refresh_platform_workspace_grant_expiry(actor, requested)
      is distinct from jsonb_build_array(jsonb_build_object('brandId',a,'expiresAt',last_expiry))
     or public.refresh_platform_workspace_grant_expiry(other_actor, requested)
      is distinct from jsonb_build_array(jsonb_build_object('brandId',b,'expiresAt',first_expiry))
     or public.refresh_platform_workspace_grant_expiry(actor, array[expired, future, inactive]) is distinct from '[]'::jsonb
     or public.refresh_platform_workspace_grant_expiry(actor, array_fill(a, array[51])) is not null
  then raise exception 'Refresh exposed an unassigned grant or returned the wrong deadline'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at = now()
  where user_id = actor and brand_id = a and expires_at = last_expiry;
  if public.refresh_platform_workspace_grant_expiry(actor, requested)
    is distinct from jsonb_build_array(jsonb_build_object('brandId',a,'expiresAt',first_expiry))
  then raise exception 'Revoked extension continued to determine the visible expiry'; end if;
  update public.platform_team_workspace_scopes set revoked_at = now()
  where user_id = actor and brand_id = a;
  update public.platform_team_members set status = 'suspended' where user_id = other_actor;
  set local role service_role;
  if public.revalidate_platform_workspace_directory(actor, requested) is distinct from array[]::text[]
     or public.revalidate_platform_workspace_directory(other_actor, requested) is not null
     or public.refresh_platform_workspace_grant_expiry(actor, requested) is distinct from '[]'::jsonb
     or public.refresh_platform_workspace_grant_expiry(other_actor, requested) is not null
  then raise exception 'Revoked or suspended directory access survived'; end if;
  reset role;

  if has_function_privilege('authenticated', 'public.revalidate_platform_workspace_directory(text,text[])', 'execute')
     or has_function_privilege('anon', 'public.revalidate_platform_workspace_directory(text,text[])', 'execute')
     or has_function_privilege('authenticated', 'public.refresh_platform_workspace_grant_expiry(text,text[])', 'execute')
     or has_function_privilege('anon', 'public.refresh_platform_workspace_grant_expiry(text,text[])', 'execute')
     or not has_function_privilege('service_role', 'public.refresh_platform_workspace_grant_expiry(text,text[])', 'execute')
     or exists (select 1 from public.platform_team_workspace_access_audit where brand_id = any(requested))
  then raise exception 'Directory refresh exposed a client grant or duplicated directory-view audits'; end if;
end;
$$;
