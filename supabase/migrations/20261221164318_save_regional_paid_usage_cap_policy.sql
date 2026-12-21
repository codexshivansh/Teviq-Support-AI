-- Additional paid usage caps retain the owner's exact currency and reviewed
-- contract. One subminor unit is one millionth of the currency's minor unit.
create table teviq_billing_private.regional_paid_usage_cap_policies (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  brand_id text not null references public.brands(id),
  owner_id text not null,
  contract_request_id uuid not null references teviq_billing_private.regional_credit_contract_reservations(request_id),
  commercial_version text not null,
  currency text not null,
  usage_price_version text not null,
  daily_cap_subminor bigint check (daily_cap_subminor>=0),
  cycle_cap_subminor bigint check (cycle_cap_subminor>=0),
  business_timezone text not null,
  recorded_at timestamptz not null default clock_timestamp(),
  check ((commercial_version,currency,usage_price_version) in (
    ('credit-subscription-inr-v2','INR','credit-recharge-inr-v2'),
    ('credit-subscription-usd-v1','USD','credit-recharge-usd-v1')
  ))
);
create index regional_paid_usage_cap_current_idx
  on teviq_billing_private.regional_paid_usage_cap_policies(brand_id,id desc);
alter table teviq_billing_private.regional_paid_usage_cap_policies enable row level security;
revoke all on teviq_billing_private.regional_paid_usage_cap_policies from public,anon,authenticated,service_role;

-- Use a stable workspace lock for policy writers and future combined funding
-- admission. The current contract and country are read after acquiring it.
create function teviq_billing_private.lock_regional_paid_usage_cap_contract(
  p_brand text,p_contract uuid,p_currency text,p_usage_price text
) returns teviq_billing_private.regional_credit_contract_reservations
language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
begin
  if current_setting('transaction_isolation')<>'read committed' then return null; end if;
  perform 1 from public.brands where id=p_brand and id<>'teviq' and is_active for update;
  if not found then return null; end if;
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and request_id=p_contract and currency=p_currency for share;
  if not found or p_usage_price is null or (contract.commercial_version,p_currency,p_usage_price) not in (
    ('credit-subscription-inr-v2','INR','credit-recharge-inr-v2'),
    ('credit-subscription-usd-v1','USD','credit-recharge-usd-v1')
  ) then return null; end if;

  perform 1 from public.client_workspace_owners
    where brand_id=p_brand and owner_user_id=contract.workspace_owner_id for share;
  if not found then return null; end if;
  perform 1 from teviq_billing_private.workspace_billing_country_bindings binding
    join teviq_billing_private.billing_country_policies country
      on (country.country_code,country.policy_version,country.currency)=(binding.country_code,binding.policy_version,binding.currency)
    where binding.brand_id=p_brand and
      (binding.business_id,binding.workspace_owner_id,binding.country_code,binding.policy_version,binding.currency)=
      (contract.business_id,contract.workspace_owner_id,contract.country_code,contract.policy_version,contract.currency)
      and country.retired_at is null for share of binding,country;
  if not found or public.resolve_reviewed_workspace_billing_market(p_brand,contract.workspace_owner_id) is null
    or exists (select from public.billing_subscriptions where brand_id=p_brand)
  then return null; end if;
  return contract;
end;
$$;

-- Only a trusted future caller can pass the authenticated owner's exact terms.
-- Append every new decision. Replaying a superseded request preserves it without
-- restoring it over a newer policy.
create function teviq_billing_private.record_regional_paid_usage_cap_policy(
  p_brand text,p_actor text,p_request uuid,p_contract uuid,p_currency text,p_usage_price text,
  p_daily bigint,p_cycle bigint,p_timezone text
) returns text language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  existing teviq_billing_private.regional_paid_usage_cap_policies%rowtype;
begin
  if p_request is null or p_actor is null or p_daily<0 or p_cycle<0
    or p_timezone is null or length(p_timezone)>64
    or not exists (select from pg_timezone_names where name=p_timezone)
  then return 'invalid_policy'; end if;

  contract := teviq_billing_private.lock_regional_paid_usage_cap_contract(p_brand,p_contract,p_currency,p_usage_price);
  if contract.workspace_owner_id is distinct from p_actor then return 'policy_unavailable'; end if;

  insert into teviq_billing_private.regional_paid_usage_cap_policies
    (request_id,brand_id,owner_id,contract_request_id,commercial_version,currency,usage_price_version,
      daily_cap_subminor,cycle_cap_subminor,business_timezone)
  values (p_request,p_brand,p_actor,contract.request_id,contract.commercial_version,p_currency,p_usage_price,
    p_daily,p_cycle,p_timezone)
  on conflict (request_id) do nothing;
  if found then return 'recorded'; end if;

  select * into existing from teviq_billing_private.regional_paid_usage_cap_policies where request_id=p_request;
  if (existing.brand_id,existing.owner_id,existing.contract_request_id,existing.commercial_version,
      existing.currency,existing.usage_price_version,existing.daily_cap_subminor,existing.cycle_cap_subminor,existing.business_timezone)
    is not distinct from (p_brand,p_actor,contract.request_id,contract.commercial_version,
      p_currency,p_usage_price,p_daily,p_cycle,p_timezone)
  then return 'already_recorded'; end if;
  return 'policy_conflict';
end;
$$;

create function teviq_billing_private.lock_regional_paid_usage_cap_policy(
  p_brand text,p_contract uuid,p_currency text,p_usage_price text
) returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  policy teviq_billing_private.regional_paid_usage_cap_policies%rowtype;
begin
  contract := teviq_billing_private.lock_regional_paid_usage_cap_contract(p_brand,p_contract,p_currency,p_usage_price);
  if contract.brand_id is null then return null; end if;
  select * into policy from teviq_billing_private.regional_paid_usage_cap_policies
    where brand_id=p_brand order by id desc limit 1;
  if not found then return jsonb_build_object('status','unconfigured'); end if;
  if (policy.owner_id,policy.contract_request_id,policy.commercial_version,policy.currency,policy.usage_price_version)
    is distinct from (contract.workspace_owner_id,contract.request_id,contract.commercial_version,p_currency,p_usage_price)
  then return null; end if;
  return jsonb_build_object(
    'status',case when policy.daily_cap_subminor is null and policy.cycle_cap_subminor is null then 'disabled' else 'configured' end,
    'requestId',policy.request_id,'contractRequestId',policy.contract_request_id,'currency',policy.currency,
    'commercialVersion',policy.commercial_version,'usagePriceVersion',policy.usage_price_version,
    'dailyCapSubminor',policy.daily_cap_subminor::text,'cycleCapSubminor',policy.cycle_cap_subminor::text,
    'businessTimezone',policy.business_timezone
  );
end;
$$;

revoke all on function teviq_billing_private.lock_regional_paid_usage_cap_contract(text,uuid,text,text),
  teviq_billing_private.record_regional_paid_usage_cap_policy(text,text,uuid,uuid,text,text,bigint,bigint,text),
  teviq_billing_private.lock_regional_paid_usage_cap_policy(text,uuid,text,text)
  from public,anon,authenticated,service_role;
