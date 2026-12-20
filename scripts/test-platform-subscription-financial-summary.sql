-- Execute within an isolated staging rollback transaction.
do $$
<<fixture>>
declare
  brand text := 'qa-platform-finance-' || gen_random_uuid();
  other_brand text := brand || '-other';
  empty_brand text := brand || '-empty';
  owner_id text := brand || '-owner';
  cofounder_id text := brand || '-cofounder';
  ops_id text := brand || '-ops';
  tech_id text := brand || '-tech';
  support_id text := brand || '-support';
  owner_scope uuid := gen_random_uuid();
  cofounder_scope uuid := gen_random_uuid();
  ops_scope uuid := gen_random_uuid();
  subscription_id uuid := gen_random_uuid();
  other_subscription_id uuid := gen_random_uuid();
  started_at timestamptz := now()-interval '90 days';
  first_charge_at timestamptz := started_at+interval '72 hours';
  expected jsonb := jsonb_build_object('brandId',brand,'currency','INR',
    'chargesPaise','90000','refundsPaise','105000','netPostedPaise','-15000');
  payload jsonb;
  denied_actor text;
begin
  insert into public.brands(id,brand_name,brand_category,support_language,is_active)
  values (brand,'Ledger QA','fashion','English',true),
    (other_brand,'Other ledger QA','fashion','English',true), (empty_brand,'Empty ledger QA','fashion','English',true);
  insert into public.platform_team_members(user_id,role,status,verified_by,verification_reference,verified_at)
  values (owner_id,'platform_owner','active','fixture','fixture',now()),
    (cofounder_id,'cofounder_admin','active','fixture','fixture',now()),
    (ops_id,'operations_manager','active','fixture','fixture',now()),
    (tech_id,'technical_admin','active','fixture','fixture',now()),
    (support_id,'support_staff','active','fixture','fixture',now());
  insert into public.platform_team_workspace_scopes(id,user_id,brand_id,granted_by,evidence_reference,granted_at,expires_at)
  values (owner_scope,owner_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),owner_id,empty_brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (cofounder_scope,cofounder_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (ops_scope,ops_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),tech_id,brand,owner_id,'fixture',now(),now()+interval '1 hour'),
    (gen_random_uuid(),support_id,brand,owner_id,'fixture',now(),now()+interval '1 hour');

  insert into public.billing_subscriptions (
    id,brand_id,owner_user_id,plan_version,provider_plan_id,provider_subscription_id,
    amount_paise,currency,features,max_calls_per_day,max_tokens_per_day,consent_version,
    trial_started_at,trial_ends_at,access_started_at
  ) values (subscription_id,brand,brand||'-payer','starter-test-v1','fixture-plan',brand||'-mandate',
    99900,'INR','["widget"]',30,30000,'fixture',started_at,first_charge_at,started_at),
    (other_subscription_id,other_brand,other_brand||'-payer','starter-test-v1','fixture-plan',other_brand||'-mandate',
    99900,'INR','["widget"]',30,30000,'fixture',started_at,first_charge_at,started_at);
  insert into public.billing_subscription_payments (payment_id,invoice_id,subscription_id,
    period_start,period_end,amount_paise,provider_subscription_id,provider_paid_at,created_at)
  values (brand||'-older-pay',brand||'-older-invoice',subscription_id,
      first_charge_at,now()-interval '52 days',120000,brand||'-mandate',first_charge_at,now()-interval '52 days'),
    (other_brand||'-payment',other_brand||'-invoice',other_subscription_id,
      first_charge_at,now()-interval '52 days',99900,other_brand||'-mandate',first_charge_at,now()-interval '2 days');
  update public.billing_subscriptions set paid_until=now()-interval '52 days' where id=fixture.subscription_id;
  insert into public.billing_subscription_payments (payment_id,invoice_id,subscription_id,
    period_start,period_end,amount_paise,provider_subscription_id,created_at)
  values (brand||'-recent-pay',brand||'-recent-invoice',subscription_id,
    now()-interval '52 days',now()-interval '22 days',90000,brand||'-mandate',now()-interval '2 days');
  update public.billing_subscriptions set paid_until=now()-interval '22 days' where id=fixture.subscription_id;
  insert into public.billing_subscription_payments (payment_id,invoice_id,subscription_id,
    period_start,period_end,amount_paise,provider_subscription_id,created_at)
  values (brand||'-future-pay',brand||'-future-invoice',subscription_id,
    now()-interval '22 days',now()+interval '8 days',99900,brand||'-mandate',now()+interval '1 day');

  insert into public.billing_subscription_refund_events (provider_refund_id,payment_id,amount_paise,currency,recorded_at)
  values ('rfnd_'||replace(gen_random_uuid()::text,'-',''),brand||'-older-pay',100000,'INR',now()-interval '2 days'),
    ('rfnd_'||replace(gen_random_uuid()::text,'-',''),brand||'-older-pay',100,'INR',now()-interval '31 days'),
    ('rfnd_'||replace(gen_random_uuid()::text,'-',''),brand||'-recent-pay',2000,'INR',now()-interval '2 days'),
    ('rfnd_'||replace(gen_random_uuid()::text,'-',''),brand||'-recent-pay',3000,'INR',now()-interval '1 day'),
    ('rfnd_'||replace(gen_random_uuid()::text,'-',''),brand||'-recent-pay',45,'INR',now()+interval '1 hour'),
    ('rfnd_'||replace(gen_random_uuid()::text,'-',''),other_brand||'-payment',10000,'INR',now()-interval '1 day');

  set local role service_role;
  if public.read_platform_subscription_financial_summary(owner_id,brand) is distinct from expected
    or public.read_platform_subscription_financial_summary(cofounder_id,brand) is distinct from expected
    or public.read_platform_subscription_financial_summary(owner_id,other_brand) is not null
    or public.read_platform_subscription_financial_summary(cofounder_id,other_brand) is not null
    or public.read_platform_subscription_financial_summary(owner_id,empty_brand) is distinct from
      jsonb_build_object('brandId',empty_brand,'currency','INR','chargesPaise','0','refundsPaise','0','netPostedPaise','0')
  then raise exception 'Subscription ledger totals did not match posting windows and exact workspace'; end if;
  foreach denied_actor in array array[ops_id,tech_id,support_id] loop
    if public.read_platform_subscription_financial_summary(denied_actor,brand) is not null
    then raise exception 'Ineligible platform role can read the subscription ledger'; end if;
  end loop;

  payload := public.list_platform_workspace_read_restrictions(owner_id,cofounder_scope);
  if not (payload->'eligible' @> '["subscription_finance"]'::jsonb)
    or public.set_platform_workspace_read_restriction(owner_id,ops_scope,'subscription_finance',true)
    or public.set_platform_workspace_read_restriction(cofounder_id,cofounder_scope,'subscription_finance',true)
    or not public.set_platform_workspace_read_restriction(owner_id,cofounder_scope,'subscription_finance',true)
    or public.read_platform_subscription_financial_summary(cofounder_id,brand) is not null
    or public.read_platform_workspace_setup_status(cofounder_id,brand) is null
    or not public.set_platform_workspace_read_restriction(owner_id,cofounder_scope,'subscription_finance',false)
    or public.read_platform_subscription_financial_summary(cofounder_id,brand) is distinct from expected
  then raise exception 'Financial restriction or restore exceeded the intended workspace capability'; end if;
  payload := public.list_platform_team_audit(owner_id,null,null);
  if not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.financial_summary.read','actorId',cofounder_id,'actorRole','cofounder_admin',
      'brandId',brand,'scopeId',cofounder_scope
    ))) or not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restricted','actorId',owner_id,'memberId',cofounder_id,
      'brandId',brand,'scopeId',cofounder_scope,'permission','subscription_finance'
    ))) or not (payload @> jsonb_build_array(jsonb_build_object(
      'action','workspace.permission.restored','actorId',owner_id,'memberId',cofounder_id,
      'brandId',brand,'scopeId',cofounder_scope,'permission','subscription_finance'
    )))
  then raise exception 'Financial audit did not bind the actor to the exact grant'; end if;
  reset role;

  update public.platform_team_workspace_scopes set revoked_at=now() where id=cofounder_scope;
  update public.platform_team_members set status='suspended' where user_id=owner_id;
  set local role service_role;
  if public.read_platform_subscription_financial_summary(cofounder_id,brand) is not null
    or public.read_platform_subscription_financial_summary(owner_id,brand) is not null
  then raise exception 'Revoked grant or suspended member retained financial access'; end if;
  reset role;
  if (select count(*) from public.platform_team_workspace_access_audit audit
    where audit.scope_id=cofounder_scope and audit.action='workspace.financial_summary.read') <> 2
  then raise exception 'Denied attempts added financial read audit events'; end if;
  if has_function_privilege('authenticated','public.read_platform_subscription_financial_summary(text,text)','execute')
    or has_function_privilege('anon','public.read_platform_subscription_financial_summary(text,text)','execute')
  then raise exception 'Financial summary function exposed directly to clients'; end if;
end $$;
