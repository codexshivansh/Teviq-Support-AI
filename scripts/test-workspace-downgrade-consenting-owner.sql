\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('downgrade-consent-fixture', 'Downgrade consent fixture', 'fashion', 'English', true);
insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('downgrade-successor', 'downgrade-consent-fixture', 'downgrade-consent-provisioner');
insert into public.workspace_team_members (brand_id, user_id, role, status)
values ('downgrade-consent-fixture', 'downgrade-retained-agent', 'agent', 'active');

insert into public.billing_subscriptions (
  id, brand_id, owner_user_id, plan_version, provider_plan_id, provider_subscription_id,
  amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
  provider_status, provider_start_at, trial_started_at, trial_ends_at, access_started_at, paid_until
)
values (
  'fe7a81cf-a8d3-445e-bd29-507394260cb9', 'downgrade-consent-fixture', 'downgrade-prior-payer',
  'standard-test-v1', 'plan_DowngradeStandard', 'sub_DowngradeConsentPredecessor',
  249900, 'INR', '["widget","whatsapp"]', 30, 30000, 'test',
  'completed', date_trunc('second', now()) - interval '26 days',
  date_trunc('second', now()) - interval '29 days', date_trunc('second', now()) - interval '26 days',
  date_trunc('second', now()) - interval '29 days', null
);
insert into public.billing_subscription_payments (
  payment_id, invoice_id, subscription_id, provider_subscription_id,
  period_start, period_end, amount_paise, provider_paid_at
)
select 'pay_DowngradeConsentSource', 'inv_DowngradeConsentSource', id, provider_subscription_id,
  trial_ends_at, trial_ends_at + interval '30 days', amount_paise, trial_ends_at
from public.billing_subscriptions where brand_id = 'downgrade-consent-fixture';
update public.billing_subscriptions set paid_until = trial_ends_at + interval '30 days'
where brand_id = 'downgrade-consent-fixture';
select public.record_subscription_usage_cycle('fe7a81cf-a8d3-445e-bd29-507394260cb9', 'pay_DowngradeConsentSource');

select public.create_workspace_owner_renewal_intent(
  brand_id, 'downgrade-successor', id, '107d1871-e9b2-4071-8dce-a6e1d5360a77',
  'scheduled-downgrade-autopay-v1', provider_subscription_id, provider_status,
  paid_until, null, null,
  '{"id":"starter-test-v1","provider_plan_id":"plan_DowngradeStarter","amount_paise":99900,"currency":"INR","features":["widget"],"max_calls_per_day":30,"max_tokens_per_day":30000}'
)
from public.billing_subscriptions where brand_id = 'downgrade-consent-fixture';

update public.billing_mandate_replacements
set provider_subscription_id = 'sub_DowngradeConsentReplacement', created_at = now() - interval '5 seconds'
where id = '107d1871-e9b2-4071-8dce-a6e1d5360a77';

do $$
declare
  fixture constant text := 'downgrade-consent-fixture';
  owner_id constant text := 'downgrade-successor';
  historical_payer constant text := 'downgrade-prior-payer';
  replacement constant uuid := '107d1871-e9b2-4071-8dce-a6e1d5360a77';
  lease constant uuid := 'a31dfb0d-27b8-4ccc-9ea1-ffec37151717';
  claimed jsonb;
  owner_roster jsonb;
begin
  if not exists (
    select 1 from public.billing_mandate_replacements
    where id = replacement and consenting_user_id = owner_id
      and downgrade_owner_user_id = historical_payer
  ) then raise exception 'The replacement lost its distinct owner and payer bindings'; end if;

  owner_roster := public.workspace_team_roster(owner_id, fixture);
  if owner_roster->'scheduledDowngrade'->>'replacementId' is distinct from replacement::text
     or owner_roster->'scheduledDowngrade'->>'seatLimit' is distinct from '3'
     or owner_roster->'paidEntitlements'->>'seatLimit' is distinct from '5'
     or public.workspace_team_roster(historical_payer, fixture) is not null then
    raise exception 'Downgrade visibility must follow the current consenting owner';
  end if;

  if not public.set_workspace_team_downgrade_retention(fixture, owner_id, replacement, array['downgrade-retained-agent']) then
    raise exception 'The current consenting owner could not save retention choices';
  end if;
  if public.set_workspace_team_downgrade_retention(fixture, historical_payer, replacement, array[]::text[]) then
    raise exception 'The historical payer changed retention choices';
  end if;
  if public.workspace_team_roster(owner_id, fixture)->'scheduledDowngrade'->'retainedUserIds'
     is distinct from '["downgrade-retained-agent"]'::jsonb then
    raise exception 'The roster did not reflect the current owner retention choices';
  end if;

  if not public.observe_downgrade_provider_state(replacement, 'sub_DowngradeConsentReplacement',
      'authenticated', now() - interval '3 seconds', null, false)
     or not public.observe_downgrade_provider_state(replacement, 'sub_DowngradeConsentReplacement',
      'authenticated', now() - interval '2 seconds', null, false) then
    raise exception 'Authenticated observations were not retained';
  end if;
  if (select count(*) from public.workspace_team_downgrade_notices
      where replacement_id = replacement and owner_user_id = owner_id) <> 1
     or (select count(*) from public.workspace_member_email_outbox
      where downgrade_notice_id = replacement and recipient_user_id = owner_id) <> 1
     or public.claim_workspace_member_email(fixture, historical_payer, gen_random_uuid()) is not null then
    raise exception 'The authenticated downgrade must queue exactly one notice for the current consenting owner';
  end if;
  claimed := public.claim_workspace_member_email(fixture, owner_id, lease);
  if claimed->>'kind' is distinct from 'seat_downgrade_scheduled'
     or not public.confirm_workspace_downgrade_email_lease(fixture, owner_id, (claimed->>'id')::uuid, lease) then
    raise exception 'The consenting owner could not claim and confirm the downgrade email lease';
  end if;
  if not exists (
    select 1 from public.workspace_team_activity_events(owner_id)
    where brand_id = fixture and kind = 'seat_downgrade_scheduled'
  ) or exists (
    select 1 from public.workspace_team_activity_events(historical_payer)
    where brand_id = fixture and kind = 'seat_downgrade_scheduled'
  ) then
    raise exception 'Scheduled downgrade activity was visible to the wrong subject';
  end if;

  if not public.observe_downgrade_provider_state(replacement, 'sub_DowngradeConsentReplacement',
      'active', clock_timestamp(), null, false) then
    raise exception 'Unable to record the matched active downgrade';
  end if;
  for attempt in 1..2 loop
    if not public.record_billing_renewal_charge_review(
        'fe7a81cf-a8d3-445e-bd29-507394260cb9', 'sub_DowngradeConsentPredecessor',
        'sub_DowngradeConsentReplacement', replacement, 'scheduled_downgrade', 'payment_requires_review',
        'inv_DowngradeConflict', 'pay_DowngradeConflict') then
      raise exception 'Conflicting invoice evidence was rejected';
    end if;
  end loop;
  if (select count(*) from public.billing_renewal_charge_review_events where replacement_id = replacement) <> 1
     or not exists (select from public.billing_renewal_charge_review_events where replacement_id = replacement
       and reported_invoice_id = 'inv_DowngradeConflict' and reported_payment_id = 'pay_DowngradeConflict')
     or not exists (select from public.billing_subscriptions where brand_id = fixture
       and renewal_charge_review_required and plan_version = 'standard-test-v1')
     or not exists (select from public.billing_mandate_replacements where id = replacement and activated_at is null)
     or (select count(*) from public.billing_subscription_payments
       where subscription_id = 'fe7a81cf-a8d3-445e-bd29-507394260cb9') <> 1
     or (select count(*) from public.ai_usage_cycles where brand_id = fixture and included_allowance = 3000000) <> 1
     or public.workspace_team_roster(owner_id, fixture)->'paidEntitlements'->>'seatLimit' is distinct from '5' then
    raise exception 'Conflicting invoice review changed the paid plan, seats, token cycle or payment ledger';
  end if;

  update public.client_workspace_owners set owner_user_id = 'downgrade-next-owner'
  where brand_id = fixture;
  if public.workspace_team_roster('downgrade-next-owner', fixture)->'scheduledDowngrade' is distinct from 'null'::jsonb
     or public.set_workspace_team_downgrade_retention(fixture, 'downgrade-next-owner', replacement, array[]::text[])
     or public.confirm_workspace_downgrade_email_lease(fixture, owner_id, (claimed->>'id')::uuid, lease) then
    raise exception 'A replacement owner inherited the old consent or the outgoing owner kept a delivery lease';
  end if;
end;
$$;

rollback;
