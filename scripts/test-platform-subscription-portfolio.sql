-- Execute inside an isolated staging rollback transaction.
do $$
declare
  prefix text := 'qa-platform-portfolio-' || gen_random_uuid();
  owner_id text := prefix || '-owner';
  cofounder_id text := prefix || '-cofounder';
  staff_id text := prefix || '-staff';
  moment timestamptz := date_trunc('second',clock_timestamp());
  last_scope uuid := gen_random_uuid();
  short_scope uuid := gen_random_uuid();
  payload jsonb;
begin
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',moment),
    (cofounder_id,'cofounder_admin','active','fixture','fixture',moment),
    (staff_id,'technical_admin','active','fixture','fixture',moment);
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  select prefix||'m'||n,'Portfolio QA','fashion','English',n<>7 from generate_series(1,7)n;
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  select case when n=1 then last_scope else gen_random_uuid() end,owner_id,prefix||'m'||n,owner_id,'fixture',
    moment-interval '5 minutes',moment+interval '2 hours' from unnest(array[1,2,3,4,5,7]) n;
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (short_scope,owner_id,prefix||'m1',owner_id,'overlap',moment-interval '9 minutes',moment+interval '1 hour'),
    (gen_random_uuid(),owner_id,prefix||'m6',owner_id,'expired',moment-interval '9 minutes',moment-interval '1 minute'),
    (gen_random_uuid(),cofounder_id,prefix||'m1',owner_id,'fixture',moment, moment+interval '1 hour'),
    (gen_random_uuid(),cofounder_id,prefix||'m6',owner_id,'restricted',moment, moment+interval '1 hour'),
    (gen_random_uuid(),staff_id,prefix||'m1',owner_id,'fixture',moment,moment+interval '1 hour');
  insert into public.platform_workspace_read_restrictions(user_id,brand_id,permission)
  values (cofounder_id,prefix||'m6','subscription_finance');

  insert into public.billing_subscriptions(id,brand_id,owner_user_id,plan_version,provider_plan_id,
    provider_subscription_id,amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
    trial_started_at,trial_ends_at,access_started_at,provider_status,provider_start_at,last_checked_at,subscription_refund_review_required)
  select gen_random_uuid(),prefix||'m'||n,prefix||'payer'||n,'starter-test-v1','fixture-plan',prefix||'subscription'||n,
    amounts[n],'INR','["widget"]',30,30000,'fixture',moment+(case when n=4 then interval '-33 days -1 hour' else interval '-23 days' end),
    moment+(case when n=4 then interval '-30 days -1 hour' else interval '-20 days' end),
    moment+(case when n=4 then interval '-33 days -1 hour' else interval '-23 days' end),
    case when n in (3,5) then 'authenticated' else 'active' end,
    case when n in (3,5) then moment+interval '10 days' else moment-interval '50 days' end,
    moment-interval '1 minute',n=2
  from generate_series(1,7)n cross join lateral (select array[99900,249900,319900,99900,99900,999000,999000] as amounts) a;
  insert into public.billing_subscription_payments(payment_id,invoice_id,subscription_id,period_start,period_end,
    amount_paise,provider_subscription_id,provider_paid_at,created_at)
  select owner_user_id||'pay',owner_user_id||'invoice',id,trial_ends_at,trial_ends_at+interval '30 days',
    case when brand_id=prefix||'m3' then 249900 else amount_paise end,provider_subscription_id,trial_ends_at,
    case when brand_id=prefix||'m5' then moment+interval '1 day' else trial_ends_at end
  from public.billing_subscriptions where brand_id like prefix||'%';
  update public.billing_subscriptions set paid_until=trial_ends_at+interval '30 days'
  where brand_id like prefix||'%';
  insert into public.billing_subscription_refund_events(provider_refund_id,payment_id,amount_paise,currency,recorded_at)
  select 'rfnd_'||replace(gen_random_uuid()::text,'-',''),owner_user_id||'pay',10000,'INR',moment-interval '1 hour'
    from public.billing_subscriptions where brand_id in (prefix||'m2',prefix||'m6');

  set local role service_role;
  payload := public.read_platform_subscription_portfolio(owner_id);
  if payload - array['asOf','scopeExpiresAt','groqListCost','razorpaySettlement'] is distinct from jsonb_build_object('currency','INR',
    'scopedWorkspaces',5,'paidWorkspaces',3,'renewableWorkspaces',2,'mrrPaise','419800','arrPaise','5037600',
    'chargesPaise','599700','refundsPaise','10000','netPostedPaise','589700')
    or (payload->>'scopeExpiresAt')::timestamptz is distinct from moment+interval '2 hours'
  then raise exception 'Scoped portfolio did not preserve paid coverage, deduplication and exact totals: %', payload; end if;
  payload := public.read_platform_subscription_portfolio(cofounder_id);
  if payload->>'scopedWorkspaces' is distinct from '1' or payload->>'mrrPaise' is distinct from '99900'
    or payload->>'refundsPaise' is distinct from '0' or public.read_platform_subscription_portfolio(staff_id) is not null
  then raise exception 'Portfolio leaked a restricted or foreign workspace'; end if;
  reset role;
  if not exists (select from public.platform_team_subscription_portfolio_audit
      where actor_user_id=owner_id and cardinality(scope_ids)=5 and last_scope=any(scope_ids) and not short_scope=any(scope_ids))
    or (select count(*) from public.platform_team_subscription_portfolio_audit where actor_user_id=staff_id)>0
  then raise exception 'Portfolio did not audit the exact authorized grants'; end if;

  update public.platform_team_workspace_scopes set revoked_at=clock_timestamp() where user_id=cofounder_id;
  set local role service_role;
  payload := public.read_platform_subscription_portfolio(cofounder_id);
  if payload->>'scopedWorkspaces' is distinct from '0' or payload->>'mrrPaise' is distinct from '0'
    or payload->'scopeExpiresAt' is distinct from 'null'::jsonb then raise exception 'Revoked portfolio returned earlier totals'; end if;
  reset role;
  if has_function_privilege('anon','public.read_platform_subscription_portfolio(text)','execute')
    or has_function_privilege('authenticated','public.read_platform_subscription_portfolio(text)','execute')
    or has_table_privilege('service_role','public.platform_team_subscription_portfolio_audit','select')
  then raise exception 'Portfolio data or audit granted to an unapproved role'; end if;
end $$;
