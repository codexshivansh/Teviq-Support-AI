begin;

do $$
<<fixture>>
declare
  brand constant text := 'qa-platform-dispatch-' || gen_random_uuid();
  owner_id constant text := brand || '-owner';
  worker constant uuid := gen_random_uuid();
  reason constant text := 'Provider non-delivery confirmed in the test fixture.';
  scenario text;
  original_scope uuid;
  scope_expiry timestamptz;
  event_id bigint;
  deadline timestamptz;
  expected_denial text;
begin
  if has_function_privilege('authenticated','public.authorize_platform_retry_send(bigint,uuid,boolean,boolean)','execute')
    or has_function_privilege('anon','public.authorize_platform_retry_send(bigint,uuid,boolean,boolean)','execute')
    or not has_function_privilege('service_role','public.authorize_platform_retry_send(bigint,uuid,boolean,boolean)','execute')
    or has_function_privilege('service_role','public.authorize_funded_channel_send_unscoped(bigint,uuid)','execute')
  then raise exception 'Unexpected retry dispatch grants'; end if;

  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'QA Platform Dispatch','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now());

  foreach scenario in array array[
    'allowed','funded_allowed','revoked_and_replaced','expired','suspended','disabled','accepted_after_queue'
  ] loop
    update public.platform_team_members set status='active' where user_id=owner_id;
    update public.platform_team_workspace_scopes set revoked_at=now()
      where brand_id=brand and user_id=owner_id and revoked_at is null;
    scope_expiry := now()+interval '1 minute';
    insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
    values (owner_id,brand,owner_id,'fixture',now()-interval '1 day',scope_expiry)
    returning id into original_scope;
    insert into public.channel_message_inbox(channel,account_id,message_id,brand_id,customer_id,message,event_at,status,reply)
    values ('instagram',brand,brand||scenario,brand,'qa-customer-'||scenario,'Synthetic review',now(),'needs_review','Saved reply')
    returning id into event_id;

    set local role service_role;
    if public.retry_platform_workspace_reply(owner_id,brand,event_id,reason) <> 'queued' then
      raise exception 'Scoped retry did not queue for %', scenario;
    end if;
    reset role;
    if not exists (select from public.channel_message_inbox
      where id=event_id and status='ready' and platform_retry_actor_id=owner_id and platform_retry_scope_id=original_scope) then
      raise exception 'Queued retry did not retain its exact operator and grant';
    end if;
    update public.channel_message_inbox set worker_id=worker,lease_until=now()+interval '5 minutes'
      where id=event_id;

    if scenario='revoked_and_replaced' then
      update public.platform_team_workspace_scopes set revoked_at=now() where id=original_scope;
      insert into public.platform_team_workspace_scopes(user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
      values (owner_id,brand,owner_id,'replacement-scope',now(),now()+interval '2 hours');
    elsif scenario='expired' then
      update public.platform_team_workspace_scopes set expires_at=now()-interval '1 second' where id=original_scope;
    elsif scenario='suspended' then
      update public.platform_team_members set status='suspended' where user_id=owner_id;
    elsif scenario='accepted_after_queue' then
      update public.channel_message_inbox set provider_message_id='already-accepted' where id=event_id;
    end if;

    set local role service_role;
    if public.authorize_platform_retry_send(event_id,gen_random_uuid(),false,true) is not null then
      raise exception 'A different worker authorized an existing claim';
    end if;
    if scenario='funded_allowed' then
      deadline := public.authorize_funded_channel_send(event_id,worker);
    else
      deadline := public.authorize_platform_retry_send(event_id,worker,false,scenario<>'disabled');
    end if;
    reset role;

    if scenario in ('allowed','funded_allowed') then
      if deadline is distinct from scope_expiry
        or not exists (select from public.channel_message_inbox where id=event_id and status='sending')
        or public.authorize_platform_retry_send(event_id,worker,false,true) is not null then
        raise exception 'Successful retry did not retain its grant deadline or its exclusive send state';
      end if;
    else
      expected_denial := case when scenario='accepted_after_queue' then 'provider_already_accepted'
        else 'platform_retry_access_denied' end;
      if deadline is not null or not exists (select from public.channel_message_inbox
        where id=event_id and status='needs_review' and error_code=expected_denial and reply='Saved reply') then
        raise exception 'Queued retry was not safely stopped for %', scenario;
      end if;
    end if;
    if (select count(*) from public.channel_message_reviews review
      where review.event_id=fixture.event_id and review.actor_id=owner_id and review.action='retry_reply') <> 1
      or (select count(*) from public.platform_team_workspace_access_audit audit
      where audit.scope_id=original_scope and audit.actor_user_id=owner_id and audit.action='workspace.delivery.retry') <> 1
    then raise exception 'A retry changed its original, exactly scoped approval evidence'; end if;
  end loop;
end;
$$;

rollback;
