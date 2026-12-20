begin;

insert into public.brands (id, brand_name, brand_category, support_language, is_active)
values ('qa-downgrade-email', 'Downgrade email fixture', 'fashion', 'English', true);
insert into public.client_workspace_owners (owner_user_id, brand_id, provisioned_by_user_id)
values ('qa-downgrade-email-owner', 'qa-downgrade-email', 'qa-downgrade-email-owner');
insert into public.billing_subscriptions
  (id, brand_id, owner_user_id, plan_version, provider_plan_id, amount_paise,
   currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
   provider_subscription_id, trial_started_at, trial_ends_at, access_started_at)
values ('3bb5bd23-7efd-4d5d-9e10-5c0c3a901a71', 'qa-downgrade-email', 'qa-downgrade-email-owner',
   'growth-test-v1', 'email-growth-plan', 319900, 'INR', '["widget"]', 30, 30000, 'test',
   'email-predecessor-mandate', now() - interval '43 days', now() - interval '40 days', now() - interval '43 days');
insert into public.billing_subscription_payments
  (payment_id, invoice_id, subscription_id, period_start, period_end, amount_paise, provider_subscription_id, provider_paid_at)
values ('qa-downgrade-email-payment', 'qa-downgrade-email-invoice', '3bb5bd23-7efd-4d5d-9e10-5c0c3a901a71',
   now() - interval '40 days', now() + interval '1 day', 319900, 'email-predecessor-mandate', now() - interval '40 days');
update public.billing_subscriptions set paid_until = now() + interval '1 day'
where brand_id = 'qa-downgrade-email';

do $$
declare
  workspace constant text := 'qa-downgrade-email';
  owner_id constant text := 'qa-downgrade-email-owner';
  subscription_id constant uuid := '3bb5bd23-7efd-4d5d-9e10-5c0c3a901a71';
  replacement_id uuid;
  provider text;
  attempt integer;
  lease uuid := gen_random_uuid();
  notice_id uuid;
  payload jsonb;
begin
  if has_function_privilege('authenticated','public.confirm_workspace_downgrade_email_lease(text,text,uuid,uuid)','execute')
    or has_function_privilege('anon','public.confirm_workspace_downgrade_email_lease(text,text,uuid,uuid)','execute')
    or has_function_privilege('service_role','public.workspace_downgrade_notice_is_current(uuid,text,timestamptz)','execute') then
    raise exception 'Downgrade email helpers expose an unauthorized entry point';
  end if;

  for attempt in 1..2 loop
    replacement_id := gen_random_uuid();
    provider := 'qa-downgrade-email-mandate-' || attempt;
    insert into public.billing_mandate_replacements
      (id, subscription_id, old_provider_subscription_id, provider_plan_id, plan_version,
       scheduled_start_at, consent_version, downgrade_plan, downgrade_owner_user_id,
       downgrade_predecessor_payment_id, provider_subscription_id, previous_plan_version,
       previous_provider_plan_id, previous_provider_start_at, previous_amount_paise)
    values (replacement_id, subscription_id, 'email-predecessor-mandate', 'email-starter-plan',
      'starter-test-v1', now() + interval '1 day', 'test', '{"id":"starter-test-v1"}', owner_id,
      'qa-downgrade-email-payment', provider, 'growth-test-v1', 'email-growth-plan', now() - interval '30 days', 319900);
    if exists (
      select from public.workspace_member_email_outbox where downgrade_notice_id = replacement_id
    ) then raise exception 'An unobserved downgrade queued an email'; end if;

    perform public.observe_downgrade_provider_state(
      replacement_id, provider, 'authenticated', clock_timestamp(), null, false);
    perform public.observe_downgrade_provider_state(
      replacement_id, provider, 'authenticated', clock_timestamp(), null, false);
    if (select count(*) from public.workspace_member_email_outbox
        where downgrade_notice_id = replacement_id and recipient_user_id = owner_id) <> 1 then
      raise exception 'Authenticated observation did not queue exactly one owner email';
    end if;
    if attempt = 1 then
      set local role service_role;
      if public.claim_workspace_member_email(workspace,'qa-unrelated-owner',lease) is not null
      then raise exception 'Another workspace user could claim a downgrade email'; end if;
      payload := public.claim_workspace_member_email(workspace,owner_id,lease);
      notice_id := (payload->>'id')::uuid;
      if payload->>'kind' is distinct from 'seat_downgrade_scheduled'
        or payload ? 'provider_subscription_id' or payload::text like '%' || provider || '%'
        or not public.confirm_workspace_downgrade_email_lease(workspace,owner_id,notice_id,lease)
        or public.confirm_workspace_downgrade_email_lease(workspace,owner_id,notice_id,gen_random_uuid())
        or public.confirm_workspace_downgrade_email_lease(workspace,'qa-unrelated-owner',notice_id,lease) then
        raise exception 'Downgrade claim details or lease validation were incorrect';
      end if;
      reset role;

      update public.billing_mandate_replacements set provider_status = 'cancelled', closed_at = clock_timestamp()
      where id = replacement_id;
      set local role service_role;
      if public.confirm_workspace_downgrade_email_lease(workspace,owner_id,notice_id,lease)
      then raise exception 'The claimed email survived downgrade cancellation'; end if;
      if public.finish_workspace_member_email(notice_id,lease,'accepted',gen_random_uuid())
      then raise exception 'A stale receipt could finish the cancelled downgrade email'; end if;
      reset role;
    else
      update public.client_workspace_owners set owner_user_id = 'qa-downgrade-email-successor'
      where brand_id = workspace and owner_user_id = owner_id;
      set local role service_role;
      if public.claim_workspace_member_email(workspace,owner_id,lease) is not null
        or public.claim_workspace_member_email(workspace,'qa-downgrade-email-successor',lease) is not null then
        raise exception 'A scheduled email survived a change to the owner claim';
      end if;
      reset role;
    end if;
  end loop;

  if (select count(*) from public.workspace_member_email_outbox outbox
      where outbox.brand_id = workspace and outbox.downgrade_notice_id is not null and outbox.state = 'needs_review'
        and outbox.lease is null and outbox.provider_id is null) <> 2 then
    raise exception 'Ineligible downgrade email state or delivery evidence is incorrect';
  end if;
end;
$$;

rollback;
