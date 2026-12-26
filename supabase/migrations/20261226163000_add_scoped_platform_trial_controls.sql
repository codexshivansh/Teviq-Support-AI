-- Scoped, auditable trial controls. These entry points never update contract
-- snapshots, mandate schedules, verified payment evidence, or usage records.
create table teviq_billing_private.platform_trial_audit (
  id uuid primary key default gen_random_uuid(),
  trial_id uuid not null references teviq_billing_private.regional_trials(id) on delete restrict,
  brand_id text not null references public.brands(id) on delete restrict,
  actor_id text not null references public.platform_team_members(user_id) on delete restrict,
  scope_id uuid not null references public.platform_team_workspace_scopes(id) on delete restrict,
  action text not null check (action in ('adjust_caps','suspend','grant_pilot')),
  reason text not null check (reason=btrim(reason) and length(reason) between 3 and 240),
  prior jsonb,
  updated jsonb not null,
  occurred_at timestamptz not null default clock_timestamp()
);

create index platform_trial_audit_trial_idx
  on teviq_billing_private.platform_trial_audit(trial_id,occurred_at desc);

alter table teviq_billing_private.platform_trial_audit enable row level security;
revoke all on teviq_billing_private.platform_trial_audit from public,anon,authenticated,service_role;

create function teviq_billing_private.has_verified_trial_conversion(
  p_trial teviq_billing_private.regional_trials
) returns boolean language sql stable set search_path='' as $$
  select exists (
    select 1 from teviq_billing_private.regional_paid_mandates mandate
    join teviq_billing_private.regional_paid_cycles cycle using(provider_subscription_id)
    where mandate.brand_id=(p_trial).brand_id and mandate.currency=(p_trial).currency
      and cycle.currency=(p_trial).currency and cycle.provider_paid_at>=(p_trial).starts_at
      and ((p_trial).provider_subscription_id is null
        or mandate.provider_subscription_id=(p_trial).provider_subscription_id)
  )
$$;

create function teviq_billing_private.platform_trial_tallies(p_trial_id uuid)
returns table(used_tokens bigint,held_tokens bigint,estimated_cost bigint,held_cost bigint)
language sql stable set search_path='' as $$
  select coalesce(sum(hold.actual_tokens) filter(where hold.settled_at is not null),0)::bigint,
    coalesce(sum(hold.max_tokens) filter(where hold.settled_at is null),0)::bigint,
    coalesce(sum(hold.actual_cost_microrupees) filter(where hold.settled_at is not null),0)::bigint,
    coalesce(sum(hold.held_cost_microrupees) filter(where hold.settled_at is null),0)::bigint
  from teviq_billing_private.regional_trial_holds hold where hold.trial_id=p_trial_id
$$;

-- The same role and assigned-workspace boundary used by funding review,
-- independently checked inside every read and write.
create function teviq_billing_private.lock_platform_trial_scope(p_actor text,p_brand text)
returns public.platform_team_workspace_scopes language plpgsql volatile set search_path='' as $$
declare
  permitted public.platform_team_workspace_scopes%rowtype;
begin
  if p_brand is null or p_brand='teviq' or not public.lock_platform_owner_for_wallet_refund(p_actor)
  then return null; end if;
  select * into permitted from public.platform_team_workspace_scopes grant_row
    where grant_row.user_id=p_actor and grant_row.brand_id=p_brand
      and grant_row.revoked_at is null and grant_row.granted_at<=clock_timestamp()
      and grant_row.expires_at>clock_timestamp()
    order by grant_row.expires_at desc,grant_row.id limit 1 for share;
  if permitted.expires_at<=clock_timestamp() then return null; end if;
  return permitted;
end;
$$;

revoke all on function
  teviq_billing_private.has_verified_trial_conversion(teviq_billing_private.regional_trials),
  teviq_billing_private.platform_trial_tallies(uuid),
  teviq_billing_private.lock_platform_trial_scope(text,text)
from public,anon,authenticated,service_role;

create function public.list_platform_regional_trials(p_actor text,p_after text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  items jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or not public.lock_platform_owner_for_wallet_refund(p_actor) then return null; end if;

  with visible as materialized (
    select trial.*,brand.brand_name,workspace_scope.expires_at as scope_expires_at
    from teviq_billing_private.regional_trials trial
    join public.brands brand on brand.id=trial.brand_id and brand.is_active
    cross join lateral (
      select grant_row.expires_at from public.platform_team_workspace_scopes grant_row
        where grant_row.user_id=p_actor and grant_row.brand_id=trial.brand_id and grant_row.revoked_at is null
          and grant_row.granted_at<=clock_timestamp() and grant_row.expires_at>clock_timestamp()
        order by grant_row.expires_at desc,grant_row.id limit 1 for share
    ) workspace_scope
    where trial.brand_id<>'teviq' and (p_after is null or trial.brand_id>p_after)
    order by trial.brand_id limit 21
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'brandId',trial.brand_id,'name',visible.brand_name,'scopeExpiresAt',visible.scope_expires_at,
    'currency',trial.currency,'source',trial.source,'startsAt',trial.starts_at,'expiresAt',trial.expires_at,
    'tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees,
    'usedTokens',usage.used_tokens,'heldTokens',usage.held_tokens,
    'estimatedCostMicrorupees',usage.estimated_cost,'heldCostMicrorupees',usage.held_cost,
    'state',case when teviq_billing_private.has_verified_trial_conversion(trial) then 'converted'
      when trial.suspended_at is not null then 'suspended'
      when trial.expires_at<=clock_timestamp() then 'expired'
      when trial.starts_at>clock_timestamp() then 'upcoming' else 'active' end
  ) order by trial.brand_id),'[]'::jsonb) into items
  from visible
  join teviq_billing_private.regional_trials trial on trial.id=visible.id
  cross join lateral teviq_billing_private.platform_trial_tallies(trial.id) usage
  where visible.scope_expires_at>clock_timestamp();

  return items;
end;
$$;

create function public.adjust_platform_regional_trial(
  p_actor text,p_brand text,p_action text,p_reason text,p_token_cap bigint,p_cost_cap bigint,
  p_expected_tokens bigint,p_expected_cost bigint
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  permitted public.platform_team_workspace_scopes%rowtype;
  trial teviq_billing_private.regional_trials%rowtype;
  tallies record;
  previous jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_action is null or p_action not in ('adjust_caps','suspend')
    or p_reason is null or length(btrim(p_reason)) not between 3 and 240
    or (p_action='adjust_caps' and (
      p_token_cap is null or p_token_cap not between 1 and 9007199252740991
      or p_cost_cap is null or p_cost_cap not between 1 and 9007199254740991
      or p_expected_tokens is null or p_expected_cost is null
    )) or (p_action='suspend' and (p_token_cap is not null or p_cost_cap is not null
      or p_expected_tokens is not null or p_expected_cost is not null))
  then return 'invalid'; end if;

  permitted := teviq_billing_private.lock_platform_trial_scope(p_actor,p_brand);
  if permitted.id is null then return 'denied'; end if;
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found then return 'denied'; end if;
  select * into trial from teviq_billing_private.regional_trials where brand_id=p_brand for update;
  if permitted.expires_at<=clock_timestamp() then return 'denied'; end if;
  if not found or trial.expires_at<=clock_timestamp()
    or teviq_billing_private.has_verified_trial_conversion(trial) then return 'unavailable'; end if;
  perform 1 from public.client_workspace_owners
    where brand_id=p_brand and owner_user_id=trial.owner_id for share;
  if not found then return 'unavailable'; end if;
  if p_action='suspend' and trial.suspended_at is not null then return 'unchanged'; end if;
  if trial.suspended_at is not null then return 'unavailable'; end if;

  previous := jsonb_build_object('tokenCap',trial.token_cap,
    'costCapMicrorupees',trial.cost_cap_microrupees,'suspendedAt',trial.suspended_at);

  if p_action='adjust_caps' then
    if (p_expected_tokens,p_expected_cost) is distinct from (trial.token_cap,trial.cost_cap_microrupees)
    then return 'changed'; end if;
    if (p_token_cap,p_cost_cap) is not distinct from (trial.token_cap,trial.cost_cap_microrupees)
    then return 'unchanged'; end if;
    select * into tallies from teviq_billing_private.platform_trial_tallies(trial.id);
    if p_token_cap<tallies.used_tokens+tallies.held_tokens or p_cost_cap<tallies.estimated_cost+tallies.held_cost
    then return 'cap_below_usage'; end if;
    if permitted.expires_at<=clock_timestamp() then return 'denied'; end if;
    update teviq_billing_private.regional_trials
      set token_cap=p_token_cap,cost_cap_microrupees=p_cost_cap
      where id=trial.id returning * into trial;
  else
    update teviq_billing_private.regional_trials set suspended_at=clock_timestamp()
      where id=trial.id returning * into trial;
  end if;

  insert into teviq_billing_private.platform_trial_audit
    (trial_id,brand_id,actor_id,scope_id,action,reason,prior,updated)
  values(trial.id,p_brand,p_actor,permitted.id,p_action,btrim(p_reason),previous,
    jsonb_build_object('tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees,
      'suspendedAt',trial.suspended_at));
  return 'updated';
end;
$$;

revoke all on function public.list_platform_regional_trials(text,text),
  public.adjust_platform_regional_trial(text,text,text,text,bigint,bigint,bigint,bigint)
from public,anon,authenticated,service_role;
grant execute on function public.list_platform_regional_trials(text,text),
  public.adjust_platform_regional_trial(text,text,text,text,bigint,bigint,bigint,bigint)
to service_role;

create function public.grant_platform_regional_trial_pilot(
  p_actor text,p_brand text,p_trial uuid,p_expires_at timestamptz,p_reason text
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  permitted public.platform_team_workspace_scopes%rowtype;
  result text;
  trial teviq_billing_private.regional_trials%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_reason is null or length(btrim(p_reason)) not between 3 and 240
  then return 'invalid_grant'; end if;
  permitted := teviq_billing_private.lock_platform_trial_scope(p_actor,p_brand);
  if permitted.id is null then return 'denied'; end if;
  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or permitted.expires_at<=clock_timestamp() then return 'denied'; end if;

  begin
    result := public.grant_reviewed_regional_trial_pilot(p_brand,p_actor,p_trial,p_expires_at,p_reason);
    if permitted.expires_at<=clock_timestamp() then
      raise exception using errcode='PTR01',message='platform_trial_scope_expired';
    end if;
    if result='granted' then
      select * into strict trial from teviq_billing_private.regional_trials where id=p_trial and brand_id=p_brand;
      insert into teviq_billing_private.platform_trial_audit
        (trial_id,brand_id,actor_id,scope_id,action,reason,updated)
      values(p_trial,p_brand,p_actor,permitted.id,'grant_pilot',btrim(p_reason),
        jsonb_build_object('tokenCap',trial.token_cap,'costCapMicrorupees',trial.cost_cap_microrupees,
          'startsAt',trial.starts_at,'expiresAt',trial.expires_at));
    end if;
    return result;
  exception when sqlstate 'PTR01' then
    return 'denied';
  end;
end;
$$;

revoke all on function public.grant_platform_regional_trial_pilot(text,text,uuid,timestamptz,text)
from public,anon,authenticated,service_role;
grant execute on function public.grant_platform_regional_trial_pilot(text,text,uuid,timestamptz,text)
to service_role;
