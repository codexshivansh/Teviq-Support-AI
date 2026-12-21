-- Run inside a rollback-only Billing lifecycle fixture.
do $fixture$
declare
  brand constant text := 'qa-postpaid-verified-lifecycle';
  actor constant text := 'user_PostpaidLifecycleOwner';
  subscription_id constant uuid := gen_random_uuid();
  consent_id constant uuid := gen_random_uuid();
  request_id constant uuid := gen_random_uuid();
  rejected_request_id constant uuid := gen_random_uuid();
  paid_start constant timestamptz := now() - interval '1 day';
  paid_end constant timestamptz := now() + interval '29 days';
  cycle_id uuid;
  wallet_ledger_count bigint;
begin
  insert into public.brands(id, brand_name, brand_category, support_language, is_active)
  values (brand, 'Postpaid ledger QA', 'fashion', 'English', true);
  insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id)
  values (actor, brand, actor);
  insert into public.billing_subscriptions
    (id, brand_id, owner_user_id, plan_version, provider_plan_id, provider_subscription_id,
     amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version,
     trial_started_at, trial_ends_at, access_started_at, provider_status)
  values (subscription_id, brand, actor, 'standard-test-v1', 'plan_QaPostpaidLifecycle', 'sub_QaPostpaidLifecycle',
    249900, 'INR', '["widget","whatsapp"]', 30, 30000, 'fixture',
    paid_start - interval '72 hours', paid_start, paid_start - interval '72 hours', 'active');

  if public.apply_subscription_payment_with_usage_cycle(subscription_id, 'sub_QaPostpaidLifecycle',
    'pay_QaPostpaidLifecycle', 'inv_QaPostpaidLifecycle', 249900, 'INR', paid_start, paid_end,
    paid_start + interval '6 hours') is distinct from 'paid' then
    raise exception 'Verified invoice could not establish the postpaid fixture cycle';
  end if;
  select id into strict cycle_id from public.ai_usage_cycles where source_payment_id = 'pay_QaPostpaidLifecycle';
  select count(*) into wallet_ledger_count from public.ai_credit_ledger where brand_id = brand;

  if public.record_postpaid_usage_consent(consent_id, brand, actor, cycle_id, 'INR',
    'credit-recharge-inr-v2', 20000, 1000000, 1, 'qa-approved-postpaid-v1', repeat('c',64), paid_end)
      is distinct from 'recorded'
    or public.reserve_postpaid_usage(request_id, brand, consent_id, 'INR', 'credit-recharge-inr-v2', 50)
      is distinct from 'unavailable' then
    raise exception 'Recording consent alone admitted postpaid usage';
  end if;
  if public.bind_postpaid_usage_authorization(consent_id, brand, actor, 'INR',
    'credit-recharge-inr-v2', 1, repeat('d',64), paid_end) is distinct from 'verified' then
    raise exception 'Exact scoped postpaid authorization was rejected';
  end if;
  if public.reserve_postpaid_usage(request_id, brand, consent_id, 'INR', 'credit-recharge-inr-v2', 50)
      is distinct from 'reserved'
    or public.reserve_postpaid_usage(rejected_request_id, brand, consent_id, 'INR', 'credit-recharge-inr-v2', 1)
      is distinct from 'cap_exceeded' then
    raise exception 'One minor unit cap did not enforce the exact token exposure';
  end if;
  if public.revoke_postpaid_usage_consent(consent_id, brand, actor) is distinct from 'revoked' then
    raise exception 'Current owner could not revoke postpaid consent';
  end if;
  if public.reserve_postpaid_usage(rejected_request_id, brand, consent_id, 'INR', 'credit-recharge-inr-v2', 1)
    is distinct from 'unavailable' then
    raise exception 'Revoked consent admitted fresh exposure';
  end if;
  if public.finalize_postpaid_usage(request_id, brand, consent_id, 27, repeat('e',64)) is distinct from 'settled' then
    raise exception 'Existing exposure could not settle after revocation';
  end if;
  if public.finalize_postpaid_usage(request_id, brand, consent_id, 27, repeat('e',64)) is distinct from 'already_finalized' then
    raise exception 'Exact settlement replay was not idempotent';
  end if;
  if not exists (select 1 from public.ai_postpaid_consents where id = consent_id and brand_id = brand
      and revoked_by = actor and reserved_tokens = 0 and accrued_tokens = 27)
    or (select count(*) from public.ai_credit_ledger where brand_id = brand) <> wallet_ledger_count then
    raise exception 'Revocation did not preserve exact accrued exposure independently of prepaid';
  end if;
end;
$fixture$;
