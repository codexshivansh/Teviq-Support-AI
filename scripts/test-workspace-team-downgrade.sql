\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('seat-downgrade', 'Downgrade fixture', 'fashion', 'English', true);
-- The migration replay suite also runs this fixture against the earlier owner table.
do $$
begin
  if exists (
    select 1 from information_schema.columns where table_schema='public'
      and table_name='client_workspace_owners' and column_name='provisioned_by_user_id'
  ) then
    insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
    values ('downgrade-owner', 'seat-downgrade', 'downgrade-owner-fixture');
  else
    insert into public.client_workspace_owners (owner_user_id, brand_id)
    values ('downgrade-owner', 'seat-downgrade');
  end if;
end $$;
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version, paid_until, provider_subscription_id, trial_started_at, trial_ends_at, access_started_at)
values ('0520c8fb-208d-4460-a204-53179f9c67a1', 'seat-downgrade', 'downgrade-owner',
  'growth-test-v1', 'test-provider-plan', 319900, 'INR', '["widget"]', 30, 30000, 'test',
  null, 'seat-test-mandate', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');

insert into public.workspace_team_members (brand_id, user_id, role, status, created_at)
select 'seat-downgrade', 'member-' || n, 'agent', 'active', now() - (10-n) * interval '1 day'
from generate_series(1, 4) n;
insert into public.workspace_team_invitations
  (brand_id, inviter_user_id, email, role, token_hash, created_at, expires_at)
values ('seat-downgrade', 'downgrade-owner', 'pending@example.com', 'agent', repeat('ab12', 16),
        now(), now() + interval '48 hours');

insert into public.billing_subscription_payments
  (payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_subscription_id, provider_paid_at)
values ('seat-predecessor', 'seat-predecessor-invoice', '0520c8fb-208d-4460-a204-53179f9c67a1',
  now() - interval '40 days', now() - interval '1 day', 319900, 'seat-test-mandate', now() - interval '40 days');

update public.billing_subscriptions set paid_until = now() + interval '1 day'
where brand_id = 'seat-downgrade';

insert into public.billing_mandate_replacements
  (id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
   scheduled_start_at, consent_version, downgrade_plan, downgrade_owner_user_id,
   downgrade_predecessor_payment_id, provider_subscription_id, previous_plan_version,
   previous_provider_plan_id, previous_provider_start_at, previous_amount_paise)
values ('0520c8fb-208d-4460-a204-53179f9c67a3', '0520c8fb-208d-4460-a204-53179f9c67a1',
   'seat-test-mandate', 'seat-test-starter-plan', 'starter-test-v1', now() + interval '1 day',
   'test', '{"id":"starter-test-v1"}', 'downgrade-owner', 'seat-predecessor', 'seat-replacement-mandate',
   'growth-test-v1', 'test-provider-plan', now() - interval '30 days', 319900);

set local role service_role;
do $$
begin
  if public.set_workspace_team_downgrade_retention(
    'seat-downgrade', 'member-1', '0520c8fb-208d-4460-a204-53179f9c67a3', array['member-4']
  ) or public.set_workspace_team_downgrade_retention(
    'seat-downgrade', 'downgrade-owner', '0520c8fb-208d-4460-a204-53179f9c67a3', array['member-4','member-4']
  ) or not public.set_workspace_team_downgrade_retention(
    'seat-downgrade', 'downgrade-owner', '0520c8fb-208d-4460-a204-53179f9c67a3', array['member-4']
  ) then
    raise exception 'Retention selection validation failed';
  end if;
  if public.workspace_team_roster('downgrade-owner', 'seat-downgrade')->'scheduledDowngrade'->'retainedUserIds'
       is distinct from '["member-4"]'::jsonb
     or public.workspace_team_roster('downgrade-owner', 'seat-downgrade')->'scheduledDowngrade'->>'seatLimit'
       is distinct from '3'
     or public.workspace_team_roster('member-1', 'seat-downgrade') is not null then
    raise exception 'Owner roster exposed the wrong scheduled retention selection';
  end if;
end $$;
reset role;

update public.billing_mandate_replacements set scheduled_start_at = now() - interval '1 day'
where id = '0520c8fb-208d-4460-a204-53179f9c67a3';
update public.billing_subscriptions set plan_version = 'starter-test-v1', amount_paise = 99900, paid_until = now() - interval '1 day', provider_subscription_id = 'seat-replacement-mandate'
where brand_id = 'seat-downgrade';
insert into public.ai_usage_cycles (id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance)
values ('0520c8fb-208d-4460-a204-53179f9c67a2', 'seat-downgrade', '0520c8fb-208d-4460-a204-53179f9c67a1',
  now() - interval '1 day', now() + interval '1 day', 'paid', 1000000);

do $$
begin
  if (select count(*) from public.workspace_team_members where brand_id = 'seat-downgrade' and status = 'active') <> 4 then
    raise exception 'Unverified cycle changed team seats';
  end if;
end $$;

insert into public.billing_subscription_payments
  (payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_subscription_id)
values ('seat-test-payment', 'seat-test-invoice', '0520c8fb-208d-4460-a204-53179f9c67a1',
  now() - interval '1 day', now() + interval '1 day', 99900, 'seat-replacement-mandate');
update public.billing_subscriptions set paid_until = now() + interval '1 day'
where brand_id = 'seat-downgrade';
update public.ai_usage_cycles set source_payment_id = 'seat-test-payment'
where brand_id = 'seat-downgrade';

do $$
begin
  if public.workspace_team_roster('downgrade-owner', 'seat-downgrade')->'scheduledDowngrade'
       is distinct from 'null'::jsonb then
    raise exception 'Past downgrade remained editable in owner roster';
  end if;
  if public.workspace_team_role('downgrade-owner', 'seat-downgrade') is distinct from 'owner'
     or (select array_agg(user_id order by user_id) from public.workspace_team_members
         where brand_id = 'seat-downgrade' and status = 'active') is distinct from array['member-1','member-4']
     or not exists (select from public.workspace_team_invitations
         where brand_id = 'seat-downgrade' and revoked_by = 'system:billing_seat_reconciliation')
     or (select count(*) from public.workspace_team_member_audit
         where brand_id = 'seat-downgrade' and actor_user_id = 'system:billing_seat_reconciliation') <> 2 then
    raise exception 'Verified downgrade did not enforce seat limit with audit';
  end if;
end $$;

set local role service_role;
do $$
declare
  affected_activity jsonb := public.list_workspace_team_activity('member-2');
  retained_activity jsonb := public.list_workspace_team_activity('member-4');
  affected_event text := affected_activity->0->>'id';
begin
  if jsonb_array_length(affected_activity) <> 1
     or affected_activity->0->>'kind' is distinct from 'seat_limit_changed'
     or affected_activity->0->>'status' is distinct from 'suspended'
     or affected_activity->0->>'read' is distinct from 'false'
     or retained_activity is distinct from '[]'::jsonb then
    raise exception 'Downgrade activity did not identify the correct affected member';
  end if;
  if public.mark_workspace_team_activity_read('member-4', affected_event)
     or not public.mark_workspace_team_activity_read('member-2', affected_event)
     or not public.mark_workspace_team_activity_read('member-2', affected_event) then
    raise exception 'Downgrade activity receipt scope or idempotency failed';
  end if;
  if public.list_workspace_team_activity('member-2')->0->>'read' is distinct from 'true' then
    raise exception 'Downgrade activity receipt was not persisted';
  end if;
end $$;
reset role;

rollback;
