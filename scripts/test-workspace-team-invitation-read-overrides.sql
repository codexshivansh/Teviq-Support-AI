\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-seat-test', 'Team seat test', 'fashion', 'English', true);
do $$
begin
  if exists (
    select from information_schema.columns where table_schema='public'
      and table_name='client_workspace_owners' and column_name='provisioned_by_user_id'
  ) then
    insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
    values ('team-seat-owner', 'team-seat-test', 'team-seat-owner');
  else
    insert into public.client_workspace_owners (owner_user_id, brand_id)
    values ('team-seat-owner', 'team-seat-test');
  end if;
end $$;
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version, paid_until, trial_started_at, trial_ends_at, access_started_at)
values ('228f3986-1f35-4895-860d-4ac5b400a9ba', 'team-seat-test', 'team-seat-owner',
  'starter-test-v1', 'test-provider-plan', 99900, 'INR', '["widget"]', 30, 30000, 'test',
  now() + interval '1 day', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');

set local role service_role;
do $$
begin
  if exists (select from public.workspace_team_paid_entitlements('team-seat-test')) then
    raise exception 'A subscription without a verified paid cycle exposed seats';
  end if;
end $$;
reset role;

insert into public.ai_usage_cycles
  (id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance)
values ('01e70abb-2cd6-4b8d-88c3-28e38e200973', 'team-seat-test',
  '228f3986-1f35-4895-860d-4ac5b400a9ba', now() - interval '1 day',
  now() + interval '1 day', 'paid', 1000000);

set local role service_role;
do $$
begin
  begin
    perform public.reserve_workspace_team_invitation_with_overrides(
      'team-seat-test', 'team-seat-owner', 'viewer@example.test', 'viewer', repeat('a',64),
      '{"knowledge.read":true}', null, null
    );
    raise exception 'Starter accepted an invitation override';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'team_custom_permissions_unavailable' then raise; end if;
  end;
end $$;
reset role;

update public.billing_subscriptions set plan_version='standard-test-v1' where brand_id='team-seat-test';
set local role service_role;
do $$
declare
  invite uuid;
  replacement uuid;
begin
  invite := public.reserve_workspace_team_invitation_with_overrides(
    'team-seat-test', 'team-seat-owner', 'delivered+invite-qa@resend.dev', 'viewer', repeat('a',64),
    '{"knowledge.read":true}', 'delivered+invite-qa@resend.dev', '{"version":1,"ciphertext":"synthetic"}'
  );
  if invite is null
    or not (public.list_workspace_team_pending_invitations('team-seat-owner','team-seat-test') @>
      jsonb_build_array(jsonb_build_object('id',invite,'readOverrides','{"knowledge.read":true}'::jsonb)))
    or public.list_workspace_team_pending_invitations('unrelated','team-seat-test') is not null
  then raise exception 'Standard email invitation or owner-only permission preview failed'; end if;

  replacement := public.replace_workspace_team_invitation(
    'team-seat-test', 'team-seat-owner', invite, repeat('b',64)
  );
  if replacement is null or public.accept_workspace_team_invitation(
    repeat('a',64), 'team-override-viewer', array['delivered+invite-qa@resend.dev']
  ) is not null or public.accept_workspace_team_invitation(
    repeat('b',64), 'team-override-viewer', array['wrong@example.test']
  ) is not null then raise exception 'Invitation rotation or verified email check failed'; end if;

  if public.accept_workspace_team_invitation(
    repeat('b',64), 'team-override-viewer', array['delivered+invite-qa@resend.dev']
  ) is distinct from 'team-seat-test'
  then raise exception 'Invitation with overrides could not be accepted'; end if;
  if not public.workspace_team_read_allowed('team-seat-test','team-override-viewer','knowledge.read')
    or public.workspace_team_read_allowed('team-seat-test','team-override-viewer','analytics.read')
  then raise exception 'Accepted invitation did not apply the exact permission'; end if;

  if has_function_privilege('authenticated',
    'public.reserve_workspace_team_invitation_with_overrides(text,text,text,text,text,jsonb,text,jsonb)','execute')
  then raise exception 'Direct authenticated reservation privileges leaked'; end if;
end $$;
reset role;

do $$
begin
  if (select count(*) from public.workspace_team_member_audit
      where brand_id='team-seat-test' and member_user_id='team-override-viewer'
        and actor_user_id='team-seat-owner' and permission='knowledge.read'
        and new_permission_allowed is true) <> 1 then
    raise exception 'Invitation permission was not audited exactly once';
  end if;
end $$;
set local role service_role;
select public.reserve_workspace_team_invitation_with_overrides(
  'team-seat-test', 'team-seat-owner', 'future@example.test', 'viewer', repeat('c',64),
  '{"analytics.read":true}', null, null
);
reset role;
update public.billing_subscriptions set plan_version='starter-test-v1' where brand_id='team-seat-test';
set local role service_role;
do $$
begin
  if public.accept_workspace_team_invitation(
    repeat('c',64), 'team-override-future', array['wrong@example.test']
  ) is not null then raise exception 'An unmatched email learned the invitation plan state'; end if;

  begin
    perform public.accept_workspace_team_invitation(
      repeat('c',64), 'team-override-future', array['future@example.test']
    );
    raise exception 'A matched recipient did not receive the plan restriction outcome';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'team_invitation_permissions_unavailable' then raise; end if;
  end;
  if public.workspace_team_role('team-override-future','team-seat-test') is not null
  then raise exception 'Downgraded invitation exposed the previous plan permission'; end if;
end $$;
reset role;
do $$
begin
  if not exists (
    select from public.workspace_team_invitations where brand_id='team-seat-test'
      and token_hash=repeat('c',64) and accepted_at is null and revoked_at is null
  ) then raise exception 'Downgrade rejection consumed the pending invitation'; end if;
end $$;
set local role service_role;
do $$
declare
  invitation uuid;
begin
  select (item->>'id')::uuid into strict invitation
  from jsonb_array_elements(public.list_workspace_team_pending_invitations('team-seat-owner','team-seat-test')) item
  where item->>'email'='future@example.test';
  if not public.revoke_workspace_team_invitation('team-seat-test','team-seat-owner',invitation)
    or public.reserve_workspace_team_invitation(
      'team-seat-test','team-seat-owner','future@example.test','viewer',repeat('d',64)
    ) is null then
    raise exception 'Owner could not recover a Starter invitation with role defaults';
  end if;
end $$;
reset role;
rollback;
