insert into public.brands(id,brand_name,brand_category,support_language) values
 ('credit-trial-qa','Credit Trial QA','fashion','en'),
 ('credit-trial-other-qa','Credit Trial Other QA','fashion','en'),
 ('credit-trial-unverified-qa','Credit Trial Unverified QA','fashion','en');
insert into public.client_workspace_owners(owner_user_id,brand_id,provisioned_by_user_id) values
 ('credit-owner','credit-trial-qa','credit-owner'),('credit-other-owner','credit-trial-other-qa','credit-other-owner'),
 ('credit-unverified-owner','credit-trial-unverified-qa','credit-unverified-owner');
insert into public.workspace_team_members(brand_id,user_id,role,status)
 values('credit-trial-qa','credit-admin','admin','active');
insert into public.billing_verified_businesses(id) values('791991e2-7c92-4032-b67f-9f4231fb9a65');
insert into public.billing_verified_business_workspaces(brand_id,business_id) values
 ('credit-trial-qa','791991e2-7c92-4032-b67f-9f4231fb9a65'),
 ('credit-trial-other-qa','791991e2-7c92-4032-b67f-9f4231fb9a65');

do $test$
declare
  sid constant uuid := '2a39cd6b-29a1-47c3-a4b9-6689543b64d7';
  s public.billing_subscriptions%rowtype;
  cycle public.ai_usage_cycles%rowtype;
  eligibility text;
begin
  if has_function_privilege('authenticated','public.reserve_customer_credit_subscription(text,text,uuid,text,bigint,integer)','execute')
    or has_function_privilege('anon','public.customer_credit_trial_status(text,text)','execute') then
    raise exception 'The credit trial functions must be service-role only';
  end if;
  if public.customer_credit_trial_status('credit-trial-qa','credit-admin') is distinct from 'unavailable'
    or public.customer_credit_trial_status('credit-trial-unverified-qa','credit-unverified-owner') is distinct from 'verification_required' then
    raise exception 'Credit trial status disclosed eligibility without ownership or business verification';
  end if;
  begin
    perform public.reserve_customer_credit_subscription('credit-trial-qa','credit-admin',sid,'plan_CreditFixture',27000);
    raise exception 'A workspace admin must not create a credit checkout';
  exception when others then
    if sqlerrm <> 'workspace_access_denied' then raise; end if;
  end;
  begin
    perform public.reserve_customer_credit_subscription('credit-trial-unverified-qa','credit-unverified-owner',sid,'plan_CreditFixture',27000);
    raise exception 'A workspace must be linked to a verified business';
  exception when others then
    if sqlerrm <> 'verified_business_trial_required' then raise; end if;
  end;
  begin
    perform public.reserve_customer_credit_subscription('credit-trial-qa','credit-owner',sid,'plan_CreditFixture',27001);
    raise exception 'Trial offer snapshots accept configured whole credits only';
  exception when others then
    if sqlerrm <> 'credit_subscription_terms_invalid' then raise; end if;
  end;
  begin
    perform public.reserve_customer_credit_subscription('credit-trial-qa','credit-owner',sid,'plan_CreditFixture',27000,100000);
    raise exception 'Unexpected paid safety settings must fail before checkout';
  exception when others then
    if sqlerrm <> 'credit_subscription_terms_invalid' then raise; end if;
  end;
  s := public.reserve_customer_credit_subscription('credit-trial-qa','credit-owner',sid,'plan_CreditFixture',27000,36000);
  if s.credit_trial_units <> 27000 or s.amount_paise <> 99900 or s.currency <> 'INR'
    or s.features <> '["widget","whatsapp","instagram"]'::jsonb
    or s.trial_ends_at-s.trial_started_at <> interval '78 hours' or s.access_started_at is not null
    or s.provider_subscription_id is not null or s.credit_paid_daily_safety_units<>36000
    then raise exception 'Unexpected credit checkout terms'; end if;
  if public.customer_credit_trial_status('credit-trial-other-qa','credit-other-owner') is distinct from 'checkout_pending' then
    raise exception 'A second workspace cannot open a checkout for the same business';
  end if;
  begin
    perform public.reserve_customer_credit_subscription('credit-trial-qa','credit-owner',gen_random_uuid(),'plan_CreditFixture',27000);
    raise exception 'Duplicate checkout intent was allowed';
  exception when others then
    if sqlerrm <> 'subscription_exists' then raise; end if;
  end;
  begin
    update public.billing_subscriptions set credit_trial_units=28000 where id=sid;
    raise exception 'The displayed trial allowance changed after consent';
  exception when others then
    if sqlerrm <> 'credit_subscription_terms_immutable' then raise; end if;
  end;
  begin
    update public.billing_subscriptions set provider_plan_id='plan_WrongFixture' where id=sid;
    raise exception 'The provider product changed after consent';
  exception when others then
    if sqlerrm <> 'credit_subscription_terms_immutable' then raise; end if;
  end;
  begin
    update public.billing_subscriptions set credit_paid_daily_safety_units=null where id=sid;
    raise exception 'The paid safety setting changed after reservation';
  exception when others then
    if sqlerrm <> 'credit_subscription_terms_immutable' then raise; end if;
  end;
  update public.billing_subscriptions set provider_subscription_id='sub_CreditFixture' where id=sid;
  begin
    perform public.start_subscription_trial_for_mandate(sid,'sub_CreditFixture');
    raise exception 'Unconfirmed authorization started the trial';
  exception when others then
    if sqlerrm <> 'Full trial authorization is not active' then raise; end if;
  end;
  update public.billing_subscriptions set provider_status='authenticated' where id=sid;
  begin
    perform public.start_subscription_trial_for_mandate(sid,'sub_WrongFixture');
    raise exception 'Unrelated mandate started the trial';
  exception when others then
    if sqlerrm <> 'subscription_mandate_changed' then raise; end if;
  end;
  perform public.start_subscription_trial_for_mandate(sid,'sub_CreditFixture');
  perform public.start_subscription_trial_for_mandate(sid,'sub_CreditFixture');
  select * into strict cycle from public.ai_usage_cycles where subscription_id=sid and cycle_kind='trial';
  if cycle.included_allowance<>27000 or cycle.period_end-cycle.period_start<>interval '72 hours'
    or not exists(select from public.ai_trial_limits where brand_id='credit-trial-qa' and access_mode='trial' and max_tokens_per_day=30000)
    or not (public.billing_channel_allowed('credit-trial-qa','widget')
      and public.billing_channel_allowed('credit-trial-qa','whatsapp')
      and public.billing_channel_allowed('credit-trial-qa','instagram')) then
    raise exception 'Verified authorization did not grant exactly the consented trial';
  end if;
  eligibility := public.customer_credit_trial_status('credit-trial-other-qa','credit-other-owner');
  if eligibility is distinct from 'used' then
    raise exception 'A verified business can only receive one trial';
  end if;
end;
$test$;
