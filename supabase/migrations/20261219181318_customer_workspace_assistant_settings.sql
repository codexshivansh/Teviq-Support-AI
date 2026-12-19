create table public.customer_assistant_settings_audit (
  id uuid primary key default gen_random_uuid(),
  brand_id text not null references public.brands(id) on delete restrict,
  actor_user_id text not null,
  actor_role text not null check (actor_role in ('owner','admin')),
  version integer not null check (version > 0),
  changes jsonb not null check (jsonb_typeof(changes) = 'object'),
  occurred_at timestamptz not null,
  unique (brand_id,version)
);

create index customer_assistant_settings_audit_recent_idx
  on public.customer_assistant_settings_audit(brand_id,occurred_at desc,id desc);
create index platform_assistant_settings_audit_recent_idx
  on public.platform_team_workspace_access_audit(brand_id,accessed_at desc,id desc)
  where action='workspace.assistant_settings.updated';

alter table public.customer_assistant_settings_audit enable row level security;
revoke all on public.customer_assistant_settings_audit from public, anon, authenticated, service_role;

-- Both authority wrappers acquire the workspace row lock and authorize the
-- actor before calling this function. It has no client or service-role entry.
create function public.apply_workspace_assistant_settings(
  p_brand public.brands, p_expected_version integer, p_reply_tone text, p_sales_language text
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  previous_tone text := p_brand.ai_reply_tone;
  previous_language text;
  sales_language text;
  changes jsonb;
begin
  if (p_expected_version is null and (p_reply_tone is not null or p_sales_language is not null))
    or (p_expected_version is not null and
      (p_expected_version < 0 or (p_reply_tone is null and p_sales_language is null)))
    or (p_reply_tone is not null and p_reply_tone not in ('default','friendly','formal'))
    or (p_sales_language is not null and p_sales_language not in ('English','Hindi','Hinglish'))
  then return jsonb_build_object('status','invalid'); end if;

  if p_expected_version is not null and p_brand.assistant_settings_version <> p_expected_version then
    return jsonb_build_object('status','conflict');
  end if;

  previous_language := case lower(btrim(p_brand.support_language))
    when 'en' then 'English' when 'english' then 'English'
    when 'hi' then 'Hindi' when 'hindi' then 'Hindi'
    when 'hinglish' then 'Hinglish' else null end;
  sales_language := coalesce(p_sales_language,previous_language);
  if coalesce(p_reply_tone,previous_tone) is distinct from previous_tone
    or sales_language is distinct from previous_language then
    update public.brands as brand set
      ai_reply_tone=coalesce(p_reply_tone,previous_tone),
      support_language=case when sales_language is distinct from previous_language
        then sales_language else brand.support_language end
    where brand.id=p_brand.id returning brand.* into p_brand;
    changes := jsonb_build_object(
      'before',jsonb_build_object('replyTone',previous_tone,'salesLanguage',previous_language),
      'after',jsonb_build_object('replyTone',p_brand.ai_reply_tone,'salesLanguage',sales_language));
  end if;

  return jsonb_build_object('status','ok','brandId',p_brand.id,'replyTone',p_brand.ai_reply_tone,
    'salesLanguage',sales_language,'version',p_brand.assistant_settings_version,'changes',changes);
end;
$$;
revoke all on function public.apply_workspace_assistant_settings(public.brands,integer,text,text)
  from public, anon, authenticated, service_role;

create or replace function public.platform_workspace_assistant_settings(
  p_actor text, p_brand_id text, p_expected_version integer default null,
  p_reply_tone text default null, p_sales_language text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  scope public.platform_team_workspace_scopes%rowtype;
  brand public.brands%rowtype;
  result jsonb;
  checked_at timestamptz;
begin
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

  if p_expected_version is not null then
    select * into brand from public.brands where id=p_brand_id and is_active for update;
  else
    select * into brand from public.brands where id=p_brand_id and is_active for share;
  end if;
  checked_at := clock_timestamp();
  if brand.id is null or scope.expires_at <= checked_at then return null; end if;

  result := public.apply_workspace_assistant_settings(brand,p_expected_version,p_reply_tone,p_sales_language);
  if result->>'status' <> 'ok' then return result; end if;
  if result->>'changes' is not null then
    insert into public.platform_team_workspace_access_audit
      (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at,change_details)
    values (p_actor,actor_role,p_brand_id,scope.id,'workspace.assistant_settings.updated',checked_at,result->'changes');
  elsif p_expected_version is null then
    insert into public.platform_team_workspace_access_audit
      (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
    values (p_actor,actor_role,p_brand_id,scope.id,'workspace.assistant_settings.read',checked_at);
  end if;
  return result - 'changes';
end;
$$;

create function public.customer_workspace_assistant_settings(
  p_actor text, p_brand_id text, p_expected_version integer default null,
  p_reply_tone text default null, p_sales_language text default null
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  brand public.brands%rowtype;
  result jsonb;
begin
  if coalesce(public.workspace_team_operational_role(p_actor,p_brand_id),'') not in ('owner','admin')
  then return null; end if;
  -- Follow the existing subscription-then-workspace order used by membership
  -- changes, ownership transfer and the other customer settings mutations.
  if p_expected_version is not null then
    perform 1 from public.billing_subscriptions where brand_id=p_brand_id for update;
    select * into brand from public.brands where id=p_brand_id and is_active for update;
  else
    perform 1 from public.billing_subscriptions where brand_id=p_brand_id for share;
    select * into brand from public.brands where id=p_brand_id and is_active for share;
  end if;
  if brand.id is null then return null; end if;
  actor_role := public.workspace_team_operational_role(p_actor,p_brand_id);
  if coalesce(actor_role,'') not in ('owner','admin') then return null; end if;

  result := public.apply_workspace_assistant_settings(brand,p_expected_version,p_reply_tone,p_sales_language);
  if result->>'changes' is not null then
    insert into public.customer_assistant_settings_audit(brand_id,actor_user_id,actor_role,version,changes,occurred_at)
    values (p_brand_id,p_actor,actor_role,(result->>'version')::integer,result->'changes',clock_timestamp());
  end if;
  return result - 'changes';
end;
$$;
revoke all on function public.customer_workspace_assistant_settings(text,text,integer,text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.customer_workspace_assistant_settings(text,text,integer,text,text)
  to service_role;

create function public.list_customer_assistant_settings_audit(p_actor text,p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare events jsonb;
begin
  if public.workspace_team_role(p_actor,p_brand_id) is distinct from 'owner' then return null; end if;
  perform 1 from public.brands where id=p_brand_id and is_active for share;
  if not found or public.workspace_team_role(p_actor,p_brand_id) is distinct from 'owner' then return null; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'eventId',entry.id,'source',entry.source,'actorId',entry.actor_user_id,'actorRole',entry.actor_role,
    'occurredAt',entry.occurred_at,'changes',entry.changes
  ) order by entry.occurred_at desc,entry.id desc), '[]'::jsonb)
  into events
  from (
    (select id,'customer'::text as source,actor_user_id,actor_role,occurred_at,changes
     from public.customer_assistant_settings_audit where brand_id=p_brand_id
     order by occurred_at desc,id desc limit 20)
    union all
    (select id,'platform'::text,null,null,accessed_at,change_details
     from public.platform_team_workspace_access_audit
     where brand_id=p_brand_id and action='workspace.assistant_settings.updated'
     order by accessed_at desc,id desc limit 20)
    order by occurred_at desc,id desc limit 20
  ) entry;
  return events;
end;
$$;
revoke all on function public.list_customer_assistant_settings_audit(text,text)
  from public, anon, authenticated, service_role;
grant execute on function public.list_customer_assistant_settings_audit(text,text) to service_role;
