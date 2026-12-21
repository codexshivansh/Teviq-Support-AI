insert into public.brands(id, brand_name, brand_category, support_language)
select 'qa-market-resolve-' || fixture, 'Reviewed market QA', 'Software', 'English'
from unnest(array['india', 'global', 'unreviewed', 'inactive', 'transfer', 'history', 'wallet', 'recharge', 'subscription']) fixture;

insert into public.client_workspace_owners(owner_user_id, brand_id, provisioned_by_user_id)
select 'user_MarketResolve' || fixture, 'qa-market-resolve-' || fixture, 'user_MarketResolve' || fixture
from unnest(array['india', 'global', 'unreviewed', 'inactive', 'transfer', 'history', 'wallet', 'recharge', 'subscription']) fixture;

insert into public.platform_team_members(user_id, role, status, verified_by, verification_reference, verified_at)
values ('user_MarketResolveVerifier', 'platform_owner', 'active', 'fixture', 'qa-market-resolve', now());

insert into public.billing_verified_businesses(id) values ('0e804bd2-fbd7-44eb-be73-a2a5b0289f09');
insert into public.billing_verified_business_workspaces(brand_id, business_id)
select 'qa-market-resolve-' || fixture, '0e804bd2-fbd7-44eb-be73-a2a5b0289f09'::uuid
from unnest(array['india', 'global', 'unreviewed', 'inactive', 'transfer', 'history', 'wallet', 'recharge', 'subscription']) fixture;

insert into teviq_billing_private.billing_country_policies
  (country_code, policy_version, currency, approval_reference, effective_at)
values ('MX', 'qa-market-mx-v1', 'USD', 'qa-market-mx-approval', now());

do $bindings$
declare fixture text;
begin
  foreach fixture in array array['india', 'global', 'inactive', 'transfer', 'history', 'wallet', 'recharge', 'subscription'] loop
    if teviq_billing_private.bind_reviewed_workspace_billing_country(
      'qa-market-resolve-' || fixture, '0e804bd2-fbd7-44eb-be73-a2a5b0289f09',
      'user_MarketResolve' || fixture, 'user_MarketResolveVerifier',
      case when fixture = 'india' then 'IN' else 'MX' end,
      case when fixture = 'india' then 'india-billing-country-v1' else 'qa-market-mx-v1' end,
      'qa-market-review-' || fixture
    ) <> 'bound' then raise exception 'The marked workspace did not bind: %', fixture; end if;
  end loop;
  if has_function_privilege('anon', 'public.resolve_reviewed_workspace_billing_market(text,text)', 'execute')
    or has_function_privilege('authenticated', 'public.resolve_reviewed_workspace_billing_market(text,text)', 'execute')
  then raise exception 'Customer SQL role can invoke the trusted resolver'; end if;
end;
$bindings$;

-- Add original currency evidence after binding. The resolver reads it without
-- rewriting or reinterpreting it as current pricing.
insert into public.billing_orders(id, brand_id, owner_user_id, provider_order_id, plan_version, amount_paise,
  currency, duration_days, max_calls_per_day, max_tokens_per_day, features, status)
values
  ('744e8d9e-6c85-4fe2-9e63-01a19e41ab01','qa-market-resolve-india','user_MarketResolveindia',
    'order_QaMarketIndia','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled'),
  ('744e8d9e-6c85-4fe2-9e63-01a19e41ab02','qa-market-resolve-history','user_MarketResolvehistory',
    'order_QaMarketHistory','starter-test-v1',99900,'INR',30,30,30000,'["widget"]','cancelled');

insert into public.ai_wallet_recharges(id, brand_id, owner_user_id, net_paise, tax_paise, total_paise, currency)
values ('744e8d9e-6c85-4fe2-9e63-01a19e41ab03','qa-market-resolve-recharge','user_MarketResolverecharge',10000,0,10000,'INR');

insert into public.billing_subscriptions(id, brand_id, owner_user_id, plan_version, provider_plan_id,
  amount_paise, currency, features, max_calls_per_day, max_tokens_per_day, consent_version)
values ('744e8d9e-6c85-4fe2-9e63-01a19e41ab06', 'qa-market-resolve-subscription', 'user_MarketResolvesubscription',
  'starter-test-v1', 'plan_QaMarketHistory', 99900, 'INR', '["widget"]', 30, 30000, 'fixture-market');

insert into public.ai_credit_ledger(id, brand_id, entry_type, amount_subpaise, reference) values
  ('744e8d9e-6c85-4fe2-9e63-01a19e41ab04', 'qa-market-resolve-wallet', 'deposit', 5000, 'qa-market-credit'),
  ('744e8d9e-6c85-4fe2-9e63-01a19e41ab05', 'qa-market-resolve-wallet', 'refund', -5000, 'qa-market-debit');

update public.brands set is_active = false where id = 'qa-market-resolve-inactive';
update public.client_workspace_owners set owner_user_id = 'user_MarketResolveNewOwner' where brand_id = 'qa-market-resolve-transfer';

set role service_role;
do $resolve$
declare fixture text;
begin
  if public.resolve_reviewed_workspace_billing_market('qa-market-resolve-india','user_MarketResolveindia')
    is distinct from '{"market":"india","currency":"INR","policyVersion":"india-billing-country-v1"}'::jsonb
    or public.resolve_reviewed_workspace_billing_market('qa-market-resolve-global','user_MarketResolveglobal')
    is distinct from '{"market":"international","currency":"USD","policyVersion":"qa-market-mx-v1"}'::jsonb
  then raise exception 'Exact private pricing projection was unavailable or included unexpected data'; end if;

  foreach fixture in array array['unreviewed', 'inactive', 'transfer', 'history', 'wallet', 'recharge', 'subscription'] loop
    if public.resolve_reviewed_workspace_billing_market('qa-market-resolve-' || fixture, 'user_MarketResolve' || fixture)
      is not null then raise exception 'An unavailable market leaked through the resolver: %', fixture; end if;
  end loop;
  if public.resolve_reviewed_workspace_billing_market('qa-market-resolve-transfer','user_MarketResolveNewOwner') is not null
    or public.resolve_reviewed_workspace_billing_market('qa-market-resolve-global','user_MarketResolveindia') is not null
    or public.resolve_reviewed_workspace_billing_market('qa-market-resolve-global','user_MarketResolveVerifier') is not null
  then raise exception 'A stale authority or unbound identity resolved another owner market'; end if;
end;
$resolve$;
reset role;

update teviq_billing_private.billing_country_policies set retired_at = clock_timestamp()
where (country_code, policy_version) = ('MX', 'qa-market-mx-v1');
insert into teviq_billing_private.billing_country_policies
  (country_code, policy_version, currency, approval_reference, effective_at)
values ('MX', 'qa-market-mx-v2', 'USD', 'qa-market-mx-approved-replacement', now());

do $retired$
begin
  if public.resolve_reviewed_workspace_billing_market('qa-market-resolve-global','user_MarketResolveglobal') is not null
    or not exists (select from public.billing_orders
      where brand_id = 'qa-market-resolve-history' and currency = 'INR' and amount_paise = 99900 and status = 'cancelled')
    or not exists (select from teviq_billing_private.workspace_billing_country_bindings
      where brand_id = 'qa-market-resolve-global' and policy_version = 'qa-market-mx-v1' and currency = 'USD')
  then raise exception 'Policy retirement rewrote or silently upgraded a reviewed binding'; end if;
end;
$retired$;
