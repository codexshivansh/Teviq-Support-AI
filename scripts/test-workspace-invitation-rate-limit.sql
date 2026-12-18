\set ON_ERROR_STOP on
begin;
insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-invite-limit-qa', 'Invitation limit QA', 'fashion', 'English', true);
insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('invite-limit-owner', 'team-invite-limit-qa', 'invite-limit-owner');
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version, paid_until, trial_started_at, trial_ends_at, access_started_at)
values ('7d1b28b2-78df-4157-a512-2959552b5918', 'team-invite-limit-qa', 'invite-limit-owner',
  'starter-test-v1', 'test-provider-plan', 99900, 'INR', '["widget"]', 30, 30000, 'test',
  now() + interval '1 day', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');
insert into public.ai_usage_cycles
  (id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance)
values (gen_random_uuid(), 'team-invite-limit-qa', '7d1b28b2-78df-4157-a512-2959552b5918',
  now() - interval '1 day', now() + interval '1 day', 'paid', 1000000);
insert into public.workspace_team_invitations
  (brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at, revoked_by, revoked_at)
select 'team-invite-limit-qa', 'previous-owner', 'fixture-' || n || '@example.invalid', 'agent',
  md5('invite-limit-' || n) || md5('invite-limit-' || n), now() - interval '2 minutes',
  now() + interval '47 hours 58 minutes', 'previous-owner', now() - interval '1 minute'
from generate_series(1, 19) n;

do $$
declare
  workspace text := 'team-invite-limit-qa';
  actor text := 'invite-limit-owner';
  invitation_id uuid;
begin
  invitation_id := public.reserve_workspace_team_invitation(workspace, actor, 'live@example.invalid', 'agent', repeat('ab', 32));
  if invitation_id is null then raise exception 'Expected the twentieth invite to succeed'; end if;
  begin
    perform public.reserve_workspace_team_invitation(workspace, actor, 'overflow@example.invalid', 'agent', repeat('ac', 32));
    raise exception 'Expected rate limit on a free seat';
  exception when sqlstate 'PT429' then
    if sqlerrm <> 'team_invitation_rate_limited' then raise; end if;
  end;
  begin
    perform public.replace_workspace_team_invitation(workspace, actor, invitation_id, repeat('ad', 32));
    raise exception 'Expected rate limit on replacement';
  exception when sqlstate 'PT429' then
    if sqlerrm <> 'team_invitation_rate_limited' then raise; end if;
  end;
  if not exists (select 1 from public.workspace_team_invitations where id = invitation_id and revoked_at is null) then
    raise exception 'Rate-limited replacement must preserve the earlier invite';
  end if;
  update public.workspace_team_invitations set created_at = now() - interval '2 hours',
    expires_at = now() + interval '46 hours' where brand_id = workspace and revoked_at is not null;
  if public.reserve_workspace_team_invitation(workspace, actor, 'after-window@example.invalid', 'agent', repeat('ae', 32)) is null then
    raise exception 'Expected an invite after earlier issuance aged out';
  end if;
end $$;
rollback;
