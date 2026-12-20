\set ON_ERROR_STOP on
begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('team-expired-paid', 'Expired paid workspace', 'fashion', 'English', true);
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
   paid_until, provider_subscription_id, trial_started_at, trial_ends_at, access_started_at)
values ('8bbfee5c-8804-41c5-9f5a-0f304ee806c0', 'team-expired-paid', 'team-expired-owner',
  'standard-test-v1', 'test-standard', 249900, 'INR', '["widget","whatsapp"]', 30, 30000, 'test',
  null, 'team-test-mandate', now() - interval '36 days', now() - interval '33 days', now() - interval '36 days');

set local role service_role;
do $$
begin
  if public.workspace_team_manual_reply_channel_allowed('team-expired-paid', 'whatsapp') then
    raise exception 'A subscription without paid evidence exposed manual replies';
  end if;
end $$;
reset role;

insert into public.billing_subscription_payments (
  payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_subscription_id, provider_paid_at
) values ('team-manual-payment', 'team-manual-invoice', '8bbfee5c-8804-41c5-9f5a-0f304ee806c0',
  now() - interval '33 days', now() - interval '3 days', 249900, 'team-test-mandate', now() - interval '33 days');
update public.billing_subscriptions set paid_until = now() - interval '3 days'
where brand_id = 'team-expired-paid';
insert into public.ai_usage_cycles (
  id, brand_id, subscription_id, period_start, period_end, cycle_kind, included_allowance, source_payment_id
) values ('8bbfee5c-8804-41c5-9f5a-0f304ee806c1', 'team-expired-paid', '8bbfee5c-8804-41c5-9f5a-0f304ee806c0',
  now() - interval '33 days', now() - interval '3 days', 'paid', 3000000, 'team-manual-payment');

set local role service_role;
do $$
begin
  if not public.workspace_team_manual_reply_channel_allowed('team-expired-paid', 'whatsapp')
     or public.workspace_team_manual_reply_channel_allowed('team-expired-paid', 'instagram')
     or public.workspace_team_manual_reply_channel_allowed('team-expired-paid', 'widget')
     or public.workspace_team_manual_reply_channel_allowed('missing', 'whatsapp') then
    raise exception 'Manual reply authorization escaped the last verified paid channels';
  end if;
end $$;
reset role;

update public.billing_subscriptions set subscription_refund_review_required = true where brand_id = 'team-expired-paid';
set local role service_role;
do $$
begin
  if public.workspace_team_manual_reply_channel_allowed('team-expired-paid', 'whatsapp') then
    raise exception 'Refund review failed to block manual dispatch';
  end if;
end $$;
reset role;
rollback;
