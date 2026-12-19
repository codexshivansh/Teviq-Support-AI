-- Execute inside a transaction and roll back so no worker can claim the fixture.
do $$
<<fixture>>
declare
  brand text := 'qa-platform-retry-' || gen_random_uuid();
  owner_id text := brand || '-owner';
  technical_id text := brand || '-technical';
  target_id bigint;
  accepted_id bigint;
  note text := 'Provider non-delivery confirmed in test fixture.';
begin
  if has_function_privilege('authenticated','public.retry_platform_workspace_reply(text,text,bigint,text)','execute')
    or has_function_privilege('anon','public.retry_platform_workspace_reply(text,text,bigint,text)','execute')
    or not has_function_privilege('service_role','public.retry_platform_workspace_reply(text,text,bigint,text)','execute')
  then raise exception 'Unexpected retry grants'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'QA Platform Retry','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (technical_id,'technical_admin','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (technical_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status,reply)
  values ('instagram',brand,brand,brand,'qa-customer','Synthetic review',now(),'needs_review','Synthetic saved reply')
  returning id into target_id;
  insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status,reply,provider_message_id)
  values ('instagram',brand,brand||'-sent',brand,'qa-other','Synthetic review',now(),'needs_review','Synthetic saved reply',brand||'-provider')
  returning id into accepted_id;

  set local role service_role;
  if public.retry_platform_workspace_reply(owner_id,brand,target_id,note) <> 'denied'
    or public.retry_platform_workspace_reply(technical_id,brand,target_id,note) <> 'denied'
  then raise exception 'Ungranted or unauthorized platform retry'; end if;
  reset role;

  insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');
  set local role service_role;
  if public.retry_platform_workspace_reply(owner_id,brand,accepted_id,note) <> 'state_changed'
  then raise exception 'Provider-accepted event can be retried'; end if;
  if public.retry_platform_workspace_reply(owner_id,brand,target_id,note) <> 'queued'
  then raise exception 'Scoped retry failed'; end if;
  reset role;

  update public.channel_message_inbox set status='needs_review' where id=target_id;
  set local role service_role;
  if public.retry_platform_workspace_reply(owner_id,brand,target_id,note) <> 'state_changed'
  then raise exception 'Resend replay was accepted'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where user_id=owner_id and brand_id=brand;
  set local role service_role;
  if public.retry_platform_workspace_reply(owner_id,brand,target_id,note) <> 'denied'
  then raise exception 'Revoked platform scope allowed queueing'; end if;
  reset role;

  if (select count(*) from public.channel_message_reviews r
    where r.event_id=target_id and r.actor_id=owner_id and r.action='retry_reply') <> 1
    or (select count(*) from public.platform_team_workspace_access_audit a
      where a.brand_id=fixture.brand and a.actor_user_id=owner_id and a.action='workspace.delivery.retry') <> 1
  then raise exception 'Expected one event review and one scoped access audit'; end if;
end $$;
