\set ON_ERROR_STOP on
begin;
insert into public.brands (id,brand_name,brand_category,support_language,is_active)
values ('platform-setup-assigned','Assigned setup fixture','fashion','English',true),
       ('platform-setup-other','Other setup fixture','fashion','English',true);
insert into public.platform_team_members (user_id,role,status,verified_by,verification_reference,verified_at)
values ('platform-setup-owner','platform_owner','active','fixture','fixture',now()),
       ('platform-setup-operator','support_staff','active','fixture','fixture',now()),
       ('platform-setup-technician','technical_admin','active','fixture','fixture',now()),
       ('platform-setup-operations','operations_manager','active','fixture','fixture',now());
insert into public.workspace_setup_progress (brand_id,widget_installed_at,playground_confirmed_at) values ('platform-setup-assigned',now(),now());
insert into public.workspace_setup_progress (brand_id,widget_installed_at,live_message_confirmed_at) values ('platform-setup-other',now(),now());
insert into public.instagram_connections (brand_id,instagram_user_id,access_token_encrypted)
values ('platform-setup-assigned','platform-setup-ig-fixture','fixture-confidential-value');
insert into public.whatsapp_connections (brand_id,phone_number_id,is_active,access_token_encrypted)
values ('platform-setup-other','platform-setup-wa-fixture',true,'fixture-confidential-value');
insert into public.platform_team_workspace_scopes (user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
values ('platform-setup-operator','platform-setup-assigned','platform-setup-owner','fixture',
        now() - interval '1 minute', now() + interval '1 day');
insert into public.platform_team_workspace_scopes (user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
values ('platform-setup-technician','platform-setup-assigned','platform-setup-owner','fixture',
        now() - interval '1 minute', now() + interval '1 day'),
       ('platform-setup-operations','platform-setup-assigned','platform-setup-owner','fixture',
        now() - interval '1 minute', now() + interval '1 day');
insert into public.channel_message_inbox (channel,account_id,message_id,brand_id,customer_id,message,event_at,status)
values ('instagram','qa-account','qa-inbound','platform-setup-assigned','qa-customer','fixture-confidential-value',now(),'needs_review'),
       ('whatsapp','qa-account','qa-other','platform-setup-other','qa-customer','fixture-confidential-value',now(),'needs_review');
set local role service_role;
do $$
declare
  result jsonb := public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-assigned');
begin
  if result->'onboarding' is distinct from '{"playgroundConfirmed": true, "liveMessageConfirmed": false}'::jsonb
     or result ? 'inboxReview' or result->>'subscriptionSupport' is distinct from 'no_subscription'
     or public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-other') is not null then
    raise exception 'Operations onboarding view must follow its role and current workspace grant';
  end if;
end $$;
do $$
declare
  result jsonb := public.read_platform_workspace_setup_status('platform-setup-technician','platform-setup-assigned');
begin
  if result->'inboxReview' is distinct from '{"whatsapp": false, "instagram": true}'::jsonb
     or result::text like '%fixture-confidential-value%'
     or result::text like '%qa-customer%' or result ? 'onboarding' or result ? 'subscriptionSupport'
     or public.read_platform_workspace_setup_status('platform-setup-technician','platform-setup-other') is not null then
    raise exception 'Technical inbox diagnostics escaped the current workspace or disclosed event data';
  end if;
end $$;
do $$
declare
  owner_id text := 'platform-setup-owner';
  assigned text := 'platform-setup-assigned';
begin
  if public.read_platform_workspace_setup_status(owner_id,assigned) is not null then
    raise exception 'Owner gained access without grant';
  end if;
end;
$$;
do $$
declare
  operator_id text := 'platform-setup-operator';
  assigned text := 'platform-setup-assigned';
  result jsonb;
  scope_id uuid;
begin
  result := public.read_platform_workspace_setup_status(operator_id,assigned);
  if result is null or result->>'brandId' <> assigned or result->>'websiteInstallationConfirmed' <> 'true'
     or result->>'instagramConnected' <> 'true' or result->>'whatsappConnected' <> 'false'
     or result::text like '%fixture-confidential-value%'
     or result ? 'inboxReview' or result ? 'onboarding' or result ? 'subscriptionSupport'
     or public.read_platform_workspace_setup_status(operator_id,'platform-setup-other') is not null then
    raise exception 'Workspace setup data or scope isolation incorrect';
  end if;
  select (grant_row->>'scopeId')::uuid into scope_id
    from jsonb_array_elements(public.list_platform_workspace_grants('platform-setup-owner',null)) grant_row
    where grant_row->>'brandId' = assigned and grant_row->>'memberId' = operator_id;
  if not public.revoke_platform_team_workspace_scope('platform-setup-owner',scope_id) then
    raise exception 'Revoke failed';
  end if;
  if public.read_platform_workspace_setup_status(operator_id,assigned) is not null then
    raise exception 'Revoked scope still accessible';
  end if;
end;
$$;
reset role;
do $$
begin
  if (select count(*) from public.platform_team_workspace_access_audit
      where action = 'workspace.setup.read' and actor_user_id = 'platform-setup-operator') <> 1
     or has_function_privilege('authenticated','public.read_platform_workspace_setup_status(text,text)','execute') then
    raise exception 'Expected one successful audit read and no client RPC permission';
  end if;
end;
$$;
insert into public.billing_subscriptions (
  id, brand_id, owner_user_id, plan_version, provider_plan_id, provider_subscription_id,
  amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
  trial_started_at, trial_ends_at, access_started_at
) values ('504abb25-9509-44c6-a348-97c30f56e373','platform-setup-assigned','platform-setup-billing-actor',
  'starter-test-v1','fixture-private-plan','fixture-private-mandate',99900,'INR','["widget"]',30,30000,'fixture',
  now()-interval '33 days',now()-interval '30 days',now()-interval '33 days');

do $$
declare
  result jsonb;
begin
  if public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-assigned')->>'subscriptionSupport'
    is distinct from 'awaiting_verified_paid_period' then
    raise exception 'Setup without a verified paid period exposed a misleading state';
  end if;
  insert into public.billing_subscription_payments
    (payment_id,invoice_id,subscription_id,period_start,period_end,amount_paise,provider_subscription_id,provider_paid_at)
  values ('fixture-private-payment','fixture-private-invoice','504abb25-9509-44c6-a348-97c30f56e373',
    now()-interval '30 days',now()-interval '1 day',99900,'fixture-private-mandate',now()-interval '30 days');
  update public.billing_subscriptions set paid_until=now()-interval '1 day'
  where id='504abb25-9509-44c6-a348-97c30f56e373';
  if public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-assigned')->>'subscriptionSupport'
    is distinct from 'ended_verified_paid_period' then
    raise exception 'An elapsed paid period must be reported as ended';
  end if;
  insert into public.billing_subscription_payments
    (payment_id,invoice_id,subscription_id,period_start,period_end,amount_paise,provider_subscription_id)
  values ('fixture-private-renewal','fixture-private-renewal-invoice','504abb25-9509-44c6-a348-97c30f56e373',
    now()-interval '1 day',now()+interval '29 days',99900,'fixture-private-mandate');
  update public.billing_subscriptions set paid_until=now()+interval '29 days'
  where id='504abb25-9509-44c6-a348-97c30f56e373';
  result := public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-assigned');
  if result->>'subscriptionSupport' is distinct from 'current_verified_paid_period'
    or result::text like '%fixture-private%' or result::text like '%99900%' then
    raise exception 'Role-scoped subscription support state exposed financial details or lacked verified evidence';
  end if;
  update public.billing_subscriptions set subscription_refund_review_required=true
  where id='504abb25-9509-44c6-a348-97c30f56e373';
  if public.read_platform_workspace_setup_status('platform-setup-operations','platform-setup-assigned')->>'subscriptionSupport'
    is distinct from 'review_required' then
    raise exception 'Financial review must take precedence';
  end if;
end $$;

rollback;
