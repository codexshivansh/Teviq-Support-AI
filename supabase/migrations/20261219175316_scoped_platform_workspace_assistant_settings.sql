alter table public.platform_workspace_read_restrictions
  drop constraint platform_workspace_read_restrictions_permission_check,
  add constraint platform_workspace_read_restrictions_permission_check
    check (permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance','assistant_settings'));

alter table public.platform_team_workspace_access_audit
  add column change_details jsonb,
  add constraint platform_workspace_assistant_change_check check (
    (action='workspace.assistant_settings.updated' and jsonb_typeof(change_details) is not distinct from 'object')
    or (action<>'workspace.assistant_settings.updated' and change_details is null)
  ),
  drop constraint platform_team_workspace_access_audit_action_check,
  add constraint platform_team_workspace_access_audit_action_check check (
    action in ('workspace.directory.read','workspace.scope.granted','workspace.scope.revoked','workspace.setup.read',
      'workspace.delivery.retry','workspace.financial_summary.read','workspace.assistant_settings.read',
      'workspace.assistant_settings.updated','workspace.permission.restricted','workspace.permission.restored')
    and (
      (action in ('workspace.permission.restricted','workspace.permission.restored')
        and permission is not null and permission in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance','assistant_settings'))
      or (action not in ('workspace.permission.restricted','workspace.permission.restored') and permission is null)
    )
  );

create or replace function public.set_platform_workspace_read_restriction(
  p_actor text,p_scope_id uuid,p_permission text,p_restricted boolean
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  member_role text;
begin
  if p_permission is null or p_permission not in ('inbox_review','onboarding','subscription_support','support_activity','subscription_finance','assistant_settings')
    or p_restricted is null then return false; end if;

  select * into scope from public.platform_team_workspace_scopes where id=p_scope_id;
  if not found or scope.user_id=p_actor then return false; end if;

  perform 1 from public.platform_team_members where user_id in (p_actor,scope.user_id) order by user_id for update;
  if public.platform_team_role(p_actor) is distinct from 'platform_owner' then return false; end if;
  member_role := public.platform_team_role(scope.user_id);
  if member_role is null or member_role='platform_owner' then return false; end if;
  if p_restricted and not (
    (p_permission='inbox_review' and member_role='technical_admin')
    or (p_permission in ('onboarding','subscription_support','support_activity') and member_role in ('cofounder_admin','operations_manager'))
    or (p_permission='subscription_finance' and member_role='cofounder_admin')
    or (p_permission='assistant_settings' and member_role in ('cofounder_admin','technical_admin'))
  ) then return false; end if;

  select * into scope from public.platform_team_workspace_scopes
    where id=p_scope_id and revoked_at is null and granted_at <= statement_timestamp()
      and expires_at > clock_timestamp() for update;
  if not found or scope.expires_at <= clock_timestamp() then return false; end if;

  if p_restricted then
    insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
    values (scope.user_id,scope.brand_id,p_permission) on conflict do nothing;
  else
    delete from public.platform_workspace_read_restrictions
    where user_id=scope.user_id and brand_id=scope.brand_id and permission=p_permission;
  end if;
  if not found then return true; end if;

  insert into public.platform_team_workspace_access_audit
    (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at,permission)
  values (p_actor,'platform_owner',scope.brand_id,scope.id,
    case when p_restricted then 'workspace.permission.restricted' else 'workspace.permission.restored' end,
    clock_timestamp(),p_permission);
  return true;
end;
$$;
revoke all on function public.set_platform_workspace_read_restriction(text,uuid,text,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.set_platform_workspace_read_restriction(text,uuid,text,boolean)
  to service_role;

create or replace function public.list_platform_workspace_read_restrictions(p_actor text,p_scope_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'restricted', coalesce((
      select jsonb_agg(permission order by permission)
      from public.platform_workspace_read_restrictions
      where user_id=scope.user_id and brand_id=scope.brand_id
    ),'[]'::jsonb),
    'eligible', case member.role
      when 'technical_admin' then '["inbox_review","assistant_settings"]'::jsonb
      when 'cofounder_admin' then '["onboarding","subscription_support","support_activity","subscription_finance","assistant_settings"]'::jsonb
      when 'operations_manager' then '["onboarding","subscription_support","support_activity"]'::jsonb
      else '[]'::jsonb
    end
  )
  from public.platform_team_workspace_scopes scope
  cross join lateral (select public.platform_team_role(scope.user_id) as role) member
  where scope.id=p_scope_id and scope.revoked_at is null
    and scope.granted_at <= statement_timestamp() and scope.expires_at > statement_timestamp()
    and member.role is not null
    and public.platform_team_role(p_actor)='platform_owner';
$$;

alter table public.brands
  add column ai_reply_tone text not null default 'default'
    check (ai_reply_tone in ('default','friendly','formal')),
  add column assistant_settings_version integer not null default 0
    check (assistant_settings_version >= 0);

create function public.advance_workspace_assistant_settings_version()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.assistant_settings_version := old.assistant_settings_version + 1;
  return new;
end;
$$;
create trigger advance_workspace_assistant_settings_version
before update of ai_reply_tone,support_language on public.brands
for each row when (old.ai_reply_tone is distinct from new.ai_reply_tone
  or old.support_language is distinct from new.support_language)
execute function public.advance_workspace_assistant_settings_version();

revoke all on function public.advance_workspace_assistant_settings_version()
  from public, anon, authenticated, service_role;

create function public.platform_workspace_assistant_settings(
  p_actor text, p_brand_id text, p_expected_version integer default null,
  p_reply_tone text default null, p_sales_language text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  scope public.platform_team_workspace_scopes%rowtype;
  brand public.brands%rowtype;
  writing boolean := p_expected_version is not null;
  previous_tone text;
  previous_language text;
  sales_language text;
  checked_at timestamptz;
begin
  if (not writing and (p_reply_tone is not null or p_sales_language is not null))
    or (writing and (p_expected_version < 0 or (p_reply_tone is null and p_sales_language is null)))
    or (p_reply_tone is not null and p_reply_tone not in ('default','friendly','formal'))
    or (p_sales_language is not null and p_sales_language not in ('English','Hindi','Hinglish'))
  then return jsonb_build_object('status','invalid'); end if;

  select role into actor_role from public.platform_team_members
  where user_id=p_actor and status='active' and verified_at <= statement_timestamp()
    and role in ('platform_owner','cofounder_admin','technical_admin') for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
  where user_id=p_actor and brand_id=p_brand_id and revoked_at is null
    and granted_at <= statement_timestamp() and expires_at > statement_timestamp()
  order by expires_at desc,id limit 1 for share;
  if not found or (actor_role<>'platform_owner' and exists (
    select from public.platform_workspace_read_restrictions
    where user_id=p_actor and brand_id=p_brand_id and permission='assistant_settings'
  )) then return null; end if;

  if writing then
    select * into brand from public.brands where id=p_brand_id and is_active for update;
  else
    select * into brand from public.brands where id=p_brand_id and is_active for share;
  end if;
  checked_at := clock_timestamp();
  if brand.id is null or scope.expires_at <= checked_at then return null; end if;

  previous_tone := brand.ai_reply_tone;
  previous_language := case lower(btrim(brand.support_language))
    when 'en' then 'English' when 'english' then 'English'
    when 'hi' then 'Hindi' when 'hindi' then 'Hindi'
    when 'hinglish' then 'Hinglish' else null end;
  sales_language := previous_language;
  if writing then
    if brand.assistant_settings_version <> p_expected_version then
      return jsonb_build_object('status','conflict');
    end if;
    if (p_reply_tone is not null and p_reply_tone is distinct from previous_tone)
      or (p_sales_language is not null and p_sales_language is distinct from previous_language) then
      update public.brands as current_brand set
        ai_reply_tone=coalesce(p_reply_tone,current_brand.ai_reply_tone),
        support_language=case when p_sales_language is distinct from previous_language
          then coalesce(p_sales_language,current_brand.support_language) else current_brand.support_language end
      where current_brand.id=p_brand_id returning current_brand.* into brand;
      sales_language := coalesce(p_sales_language,previous_language);
      insert into public.platform_team_workspace_access_audit
        (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at,change_details)
      values (p_actor,actor_role,p_brand_id,scope.id,'workspace.assistant_settings.updated',checked_at,
        jsonb_build_object('before',jsonb_build_object('replyTone',previous_tone,'salesLanguage',previous_language),
          'after',jsonb_build_object('replyTone',brand.ai_reply_tone,'salesLanguage',sales_language)));
    end if;
  else
    insert into public.platform_team_workspace_access_audit
      (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
    values (p_actor,actor_role,p_brand_id,scope.id,'workspace.assistant_settings.read',checked_at);
  end if;

  return jsonb_build_object('status','ok','brandId',p_brand_id,'replyTone',brand.ai_reply_tone,
    'salesLanguage',sales_language,'version',brand.assistant_settings_version);
end;
$$;

revoke all on function public.platform_workspace_assistant_settings(text,text,integer,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.platform_workspace_assistant_settings(text,text,integer,text,text) to service_role;

create or replace function public.list_platform_team_audit(
  p_actor text, p_before_at timestamptz, p_before_id uuid
)
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when public.platform_team_role(p_actor) = 'platform_owner'
      and (p_before_at is null) = (p_before_id is null) then coalesce((
    select jsonb_agg(entry.details || jsonb_build_object('eventId', entry.id, 'occurredAt', entry.event_at)
      order by entry.event_at desc, entry.id desc)
    from (
      (select id, occurred_at as event_at, jsonb_build_object(
         'action', 'platform.member.updated', 'actorId', actor_user_id, 'memberId', member_user_id,
         'previousRole', previous_role, 'newRole', new_role,
         'previousStatus', previous_status, 'newStatus', new_status
       ) as details
       from public.platform_team_member_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      union all
      (select id, accessed_at as event_at, jsonb_build_object(
         'action', action, 'actorId', actor_user_id, 'actorRole', actor_role,
         'brandId', brand_id, 'scopeId', scope_id
       ) || case when permission is null then '{}'::jsonb
         else jsonb_build_object('permission',permission,'memberId',(
           select scope.user_id from public.platform_team_workspace_scopes scope
           where scope.id=access.scope_id and scope.brand_id=access.brand_id
          )) end
         || case when change_details is null then '{}'::jsonb
           else jsonb_build_object('changes',change_details) end as details
       from public.platform_team_workspace_access_audit access
       where p_before_at is null or (accessed_at, id) < (p_before_at, p_before_id)
       order by accessed_at desc, id desc limit 50)
      union all
      (select id, occurred_at as event_at, jsonb_build_object(
        'action', action, 'actorId', actor_user_id, 'invitationId', invitation_id
       ) as details
       from public.platform_team_invitation_audit
       where p_before_at is null or (occurred_at, id) < (p_before_at, p_before_id)
       order by occurred_at desc, id desc limit 50)
      order by event_at desc, id desc limit 50
    ) entry
  ), '[]'::jsonb) end;
$$;
