\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('seat-notice', 'Downgrade fixture', 'fashion', 'English', true);
insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('notice-owner', 'seat-notice', 'notice-owner');
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version, paid_until, provider_subscription_id, trial_started_at, trial_ends_at, access_started_at)
values ('0520c8fb-208d-4460-a204-53179f9c67a1', 'seat-notice', 'notice-owner',
  'growth-test-v1', 'test-provider-plan', 319900, 'INR', '["widget"]', 30, 30000, 'test',
  null, 'seat-test-mandate', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');

insert into public.billing_subscription_payments
  (payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_subscription_id, provider_paid_at)
values ('seat-predecessor', 'seat-predecessor-invoice', '0520c8fb-208d-4460-a204-53179f9c67a1',
  now() - interval '40 days', now() + interval '1 day', 319900, 'seat-test-mandate', now() - interval '40 days');

update public.billing_subscriptions set paid_until = now() + interval '1 day'
where brand_id = 'seat-notice';

insert into public.billing_mandate_replacements
  (id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
   scheduled_start_at, consent_version, downgrade_plan, downgrade_owner_user_id,
   downgrade_predecessor_payment_id, provider_subscription_id, previous_plan_version,
   previous_provider_plan_id, previous_provider_start_at, previous_amount_paise)
values ('0520c8fb-208d-4460-a204-53179f9c67a3', '0520c8fb-208d-4460-a204-53179f9c67a1',
   'seat-test-mandate', 'seat-test-starter-plan', 'starter-test-v1', now() + interval '1 day',
   'test', '{"id":"starter-test-v1"}', 'notice-owner', 'seat-predecessor', 'seat-replacement-mandate',
   'growth-test-v1', 'test-provider-plan', now() - interval '30 days', 319900);

do $$ begin
  if public.list_workspace_team_activity('notice-owner') <> '[]'::jsonb then
    raise exception 'A downgrade without provider observation generated a notice';
  end if;
end $$;
select public.observe_downgrade_provider_state(
  '0520c8fb-208d-4460-a204-53179f9c67a3','seat-replacement-mandate','authenticated',clock_timestamp(),null,false
);
select public.observe_downgrade_provider_state(
  '0520c8fb-208d-4460-a204-53179f9c67a3','seat-replacement-mandate','authenticated',clock_timestamp(),null,false
);

set local role service_role;
do $$
declare
  activity jsonb := public.list_workspace_team_activity('notice-owner');
  event_id text := 'downgrade-scheduled:0520c8fb-208d-4460-a204-53179f9c67a3';
begin
  if jsonb_array_length(activity) <> 1 or activity->0->>'kind' <> 'seat_downgrade_scheduled'
     or activity->0->>'id' <> event_id or activity::text like '%seat-replacement-mandate%'
     or public.list_workspace_team_activity('notice-outsider') <> '[]'::jsonb
     or public.mark_workspace_team_activity_read('notice-outsider',event_id) then
    raise exception 'Downgrade notice deduplication or recipient isolation failed';
  end if;
  if not public.mark_workspace_team_activity_read('notice-owner',event_id) then
    raise exception 'Owner could not mark notice read';
  end if;
end;
$$;
reset role;
update public.billing_mandate_replacements set provider_status='cancelled', closed_at=clock_timestamp()
where id = '0520c8fb-208d-4460-a204-53179f9c67a3';
do $$ begin
  if not public.list_workspace_team_activity('notice-owner')
    @> '[{"kind":"seat_downgrade_scheduled","read":true}]'::jsonb then
    raise exception 'Historical notice or receipt was removed by cancellation';
  end if;
end $$;
rollback;
