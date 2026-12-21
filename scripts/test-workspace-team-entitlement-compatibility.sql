\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('qa-team-paid-legacy', 'Legacy Team compatibility', 'fashion', 'English', true),
       ('qa-team-paid-credits', 'Credit Team compatibility', 'fashion', 'English', true),
       ('qa-team-cycle-neighbor', 'Unrelated Team cycle', 'fashion', 'English', true);

insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('qa-team-legacy-owner', 'qa-team-paid-legacy', 'qa-team-legacy-owner'),
       ('qa-team-credits-owner', 'qa-team-paid-credits', 'qa-team-credits-owner');

do $$
declare
  legacy constant text := 'qa-team-paid-legacy';
  credits constant text := 'qa-team-paid-credits';
  neighbor constant text := 'qa-team-cycle-neighbor';
  legacy_owner constant text := 'qa-team-legacy-owner';
  credits_owner constant text := 'qa-team-credits-owner';
  legacy_id constant uuid := gen_random_uuid();
  credits_id constant uuid := gen_random_uuid();
  paid_start constant timestamptz := now() - interval '1 day';
  paid_end constant timestamptz := now() + interval '29 days';
  payment_at constant timestamptz := paid_start + interval '6 hours';
  recipient constant text := 'delivered+teviq-team-compat@resend.dev';
  invite uuid;
  legacy_cycle uuid;
  mismatch record;
begin
  insert into public.billing_subscriptions
    (id, brand_id, owner_user_id, plan_version, provider_plan_id, provider_subscription_id,
     amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
     trial_started_at, trial_ends_at, access_started_at)
  values (legacy_id, legacy, legacy_owner, 'standard-test-v1', 'plan_TeamCompatLegacy', 'sub_TeamCompatLegacy',
          249900, 'INR', '["widget", "whatsapp"]', 30, 30000, 'qa',
          paid_start - interval '72 hours', paid_start, paid_start - interval '72 hours'),
         (credits_id, credits, credits_owner, 'credit-subscription-inr-v1', 'plan_TeamCompatCredits', 'sub_TeamCompatCredits',
          99900, 'INR', '["widget", "whatsapp", "instagram"]', 30, 30000, 'qa',
          paid_start - interval '72 hours', paid_start, paid_start - interval '72 hours');

  begin
    perform public.apply_subscription_payment_with_usage_cycle(legacy_id, 'sub_TeamCompatLegacy',
      'pay_TeamCompatLegacy', 'inv_TeamCompatLegacy', 249900, 'USD', paid_start, paid_end, payment_at);
    raise exception 'A foreign-currency invoice was allowed to fund a legacy INR seat';
  exception when raise_exception then
    if sqlerrm <> 'Invalid invoice' then raise; end if;
  end;
  if exists (select from public.workspace_team_paid_entitlements(legacy))
    or exists (select from public.billing_subscription_payments where subscription_id = legacy_id)
    or exists (select from public.ai_usage_cycles where subscription_id = legacy_id) then
    raise exception 'Rejected foreign currency left payment, cycle or entitlement state';
  end if;

  if public.apply_subscription_payment_with_usage_cycle(legacy_id, 'sub_TeamCompatLegacy',
      'pay_TeamCompatLegacy', 'inv_TeamCompatLegacy', 249900, 'INR', paid_start, paid_end, payment_at) is distinct from 'paid'
    or public.apply_subscription_payment_with_usage_cycle(credits_id, 'sub_TeamCompatCredits',
      'pay_TeamCompatCredits', 'inv_TeamCompatCredits', 99900, 'INR', paid_start, paid_end, payment_at) is distinct from 'paid' then
    raise exception 'Verified INR fixture payments failed';
  end if;
  select id into strict legacy_cycle from public.ai_usage_cycles where source_payment_id = 'pay_TeamCompatLegacy';
  if not exists (select from public.workspace_team_paid_entitlements(legacy)
      where plan_version = 'standard-test-v1' and seat_limit = 5 and custom_permissions and not advanced_analytics)
    or not exists (select from public.ai_usage_cycles where brand_id = credits and subscription_id = credits_id
      and source_payment_id = 'pay_TeamCompatCredits' and cycle_kind = 'paid' and included_allowance = 1000000)
    or exists (select from public.workspace_team_paid_entitlements(credits)) then
    raise exception 'Legacy seats or the deliberately unmapped paid credit-plan boundary changed';
  end if;

  insert into public.workspace_team_members (brand_id, user_id, role, status)
  values (legacy, 'qa-team-existing-agent', 'agent', 'active');
  if public.reserve_workspace_team_invitation(legacy, credits_owner, recipient, 'viewer', repeat('d',64)) is not null
    or public.reserve_workspace_team_invitation(legacy, 'qa-team-existing-agent', recipient, 'viewer', repeat('e',64)) is not null then
    raise exception 'Another owner or an existing agent issued an invitation';
  end if;
  invite := public.queue_workspace_team_invitation_email(legacy, legacy_owner, repeat('a',64), null,
    recipient, 'viewer', recipient, '{"fixture":true}');
  if invite is null then raise exception 'Current legacy owner could not reserve an available seat'; end if;

  begin
    perform public.queue_workspace_team_invitation_email(credits, credits_owner, repeat('c',64), null,
      recipient, 'viewer', recipient, '{"fixture":true}');
    raise exception 'The unmapped credit plan queued an invitation';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'team_paid_cycle_required' then raise; end if;
  end;

  for mismatch in select * from (values
    ('neighbor brand', neighbor, legacy_id, 'paid', paid_start, paid_end),
    ('foreign subscription', legacy, credits_id, 'paid', paid_start, paid_end),
    ('trial cycle', legacy, legacy_id, 'trial', paid_start, paid_end),
    ('old paid-through date', legacy, legacy_id, 'paid', paid_start, paid_end - interval '1 day'),
    ('future paid cycle', legacy, legacy_id, 'paid', paid_start + interval '2 days', paid_end)
  ) as cases(reason, brand_id, subscription_id, cycle_kind, period_start, period_end)
  loop
    update public.ai_usage_cycles
    set (brand_id, subscription_id, cycle_kind, period_start, period_end) =
      (mismatch.brand_id, mismatch.subscription_id, mismatch.cycle_kind, mismatch.period_start, mismatch.period_end)
    where id = legacy_cycle;
    if exists (select from public.workspace_team_paid_entitlements(legacy))
      or public.accept_workspace_team_invitation(repeat('a',64), 'qa-team-invitee', array[recipient]) is not null then
      raise exception 'Unmatched funding admitted Team access: %', mismatch.reason;
    end if;
    begin
      perform public.reserve_workspace_team_invitation(legacy, legacy_owner, 'new@example.invalid', 'viewer', repeat('b',64));
      raise exception 'Unmatched funding issued an invitation: %', mismatch.reason;
    exception when sqlstate 'PT409' then
      if sqlerrm <> 'team_paid_cycle_required' then raise; end if;
    end;
  end loop;

  begin
    perform public.replace_workspace_team_invitation(legacy, legacy_owner, invite, repeat('b',64));
    raise exception 'Replacing an invitation ignored the missing paid seat proof';
  exception when sqlstate 'PT409' then
    if sqlerrm <> 'team_paid_cycle_required' then raise; end if;
  end;

  if (select count(*) from public.workspace_team_invitations where brand_id in (legacy, credits)) <> 1
    or not exists (select from public.workspace_team_invitations i
      join public.workspace_invitation_email_outbox o on o.invitation_id = i.id
      where i.id = invite and i.accepted_at is null and i.revoked_at is null and o.state = 'queued')
    or exists (select from public.workspace_team_members where user_id = 'qa-team-invitee')
    or public.workspace_team_role('qa-team-existing-agent', legacy) is distinct from 'agent' then
    raise exception 'A denied invitation modified the outbox, an existing invitation or an existing role';
  end if;

  update public.ai_usage_cycles
  set (brand_id, subscription_id, cycle_kind, period_start, period_end) = (legacy, legacy_id, 'paid', paid_start, paid_end)
  where id = legacy_cycle;
  if public.accept_workspace_team_invitation(repeat('a',64), 'qa-team-invitee', array[recipient]) is distinct from legacy then
    raise exception 'Restored matching legacy cycle did not resume the existing invitation';
  end if;
  if public.workspace_team_role('qa-team-invitee', legacy) is distinct from 'viewer'
    or exists (select from public.workspace_invitation_email_outbox where invitation_id = invite) then
    raise exception 'Restored legacy invitation had an incorrect role or retained a queued email';
  end if;
end $$;
rollback;
