\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-lifecycle-test', 'Team lifecycle fixture', 'fashion', 'English', true);
do $$
begin
  if exists (
    select from information_schema.columns where table_schema='public'
      and table_name='client_workspace_owners' and column_name='provisioned_by_user_id'
  ) then
    insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
    values ('team-lifecycle-owner', 'team-lifecycle-test', 'team-lifecycle-owner');
  else
    insert into public.client_workspace_owners (owner_user_id, brand_id)
    values ('team-lifecycle-owner', 'team-lifecycle-test');
  end if;
end $$;
insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('team-lifecycle-test', 'team-lifecycle-admin', 'admin', 'active');
insert into public.billing_subscriptions (
  id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
  currency, features, max_calls_per_day, max_tokens_per_day, consent_version, access_started_at
)
values ('ccc8b341-7632-4d6b-ae34-399fc067c69a', 'team-lifecycle-test', 'team-lifecycle-owner',
  'starter-test-v1', 'test-plan', 99900, 'INR', '["widget"]', 30, 30000, 'test', date_trunc('second', now()));

do $$
begin
  if public.workspace_team_operational_role('team-lifecycle-owner', 'team-lifecycle-test') is distinct from 'owner'
     or public.workspace_team_operational_role('team-lifecycle-admin', 'team-lifecycle-test') is not null then
    raise exception 'Unverified trial exposed staff operational access';
  end if;
end $$;

insert into public.ai_usage_cycles (id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance)
select 'f838f241-668a-49f6-a940-c18d29c9ec3d', brand_id, id, access_started_at, least(trial_ends_at, access_started_at + interval '72 hours'),
  'trial', 100000 from public.billing_subscriptions where brand_id = 'team-lifecycle-test';

set local role service_role;
do $$
begin
  if public.workspace_team_operational_role('team-lifecycle-admin', 'team-lifecycle-test') is distinct from 'admin'
     or not public.workspace_team_read_allowed('team-lifecycle-test', 'team-lifecycle-admin', 'knowledge.read') then
    raise exception 'Verified trial failed to enable staff operational access';
  end if;
end $$;
reset role;

update public.billing_subscriptions set review_required = true where brand_id = 'team-lifecycle-test';

set local role service_role;
do $$
begin
  if public.workspace_team_read_allowed('team-lifecycle-test', 'team-lifecycle-admin', 'knowledge.read')
     or public.workspace_team_operational_role('team-lifecycle-admin', 'team-lifecycle-test') is not null
     or public.workspace_team_role('team-lifecycle-admin', 'team-lifecycle-test') is distinct from 'admin' then
    raise exception 'Billing review failed to restrict operations while preserving membership';
  end if;
end $$;
reset role;

rollback;
