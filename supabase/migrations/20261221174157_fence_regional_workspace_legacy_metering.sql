-- A single unassigned slot means there is no enrolled workspace on install.
-- Keep the slot across assignment so a legacy fixed-snapshot transaction
-- cannot silently miss a newly committed enrollment after waiting for its lock.
create table teviq_billing_private.regional_meta_runtime_scope (
  singleton boolean primary key default true check (singleton),
  brand_id text references public.brands(id) check (brand_id<>'teviq'),
  contract_request_id uuid references teviq_billing_private.regional_credit_contract_reservations(request_id),
  currency text check (currency in ('INR','USD')),
  state text check (state in ('enabled','paused')),
  review_reference text check (review_reference ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'),
  reviewed_at timestamptz,
  check (num_nonnulls(brand_id,contract_request_id,currency,state,review_reference,reviewed_at) in (0,6))
);
insert into teviq_billing_private.regional_meta_runtime_scope default values;
alter table teviq_billing_private.regional_meta_runtime_scope enable row level security;
revoke all on teviq_billing_private.regional_meta_runtime_scope from public,anon,authenticated,service_role;

create function teviq_billing_private.regional_meta_scope_review_current(
  p_brand text,p_contract uuid,p_currency text
) returns boolean language sql stable set search_path='' as $$
  select exists (
    select from teviq_billing_private.regional_credit_contract_reservations contract
    join teviq_billing_private.workspace_billing_country_bindings binding
      on (binding.brand_id,binding.workspace_owner_id,binding.business_id,binding.country_code,binding.policy_version,binding.currency)
        = (contract.brand_id,contract.workspace_owner_id,contract.business_id,contract.country_code,contract.policy_version,contract.currency)
    join teviq_billing_private.regional_credit_test_plan_attestations plan
      on (plan.provider_plan_id,plan.commercial_version)=(contract.provider_plan_id,contract.commercial_version)
    join teviq_billing_private.regional_credit_contract_terms terms
      on (terms.commercial_version,terms.currency)=(contract.commercial_version,contract.currency)
    where contract.brand_id=p_brand and contract.request_id=p_contract and contract.currency=p_currency
      and (contract.commercial_version,contract.currency) in (
        ('credit-subscription-inr-v2','INR'),('credit-subscription-usd-v1','USD')
      )
      and terms.retired_at is null
      and plan.withdrawn_at is null and plan.verified_at<=statement_timestamp() and plan.expires_at>statement_timestamp()
      and not exists (select from public.billing_subscriptions where brand_id=p_brand)
      and public.resolve_reviewed_workspace_billing_market(p_brand,contract.workspace_owner_id) is not null
  );
$$;

-- Preserve the rail choice if eligibility or configuration becomes stale.
create function teviq_billing_private.read_regional_meta_runtime_scope(p_brand text)
returns jsonb language sql stable set search_path='' as $$
  select jsonb_build_object(
    'brandId',scope.brand_id,'contractRequestId',scope.contract_request_id,'currency',scope.currency,
    'state',case when scope.state='enabled' and teviq_billing_private.regional_meta_scope_review_current(
      scope.brand_id,scope.contract_request_id,scope.currency) then 'enabled' else 'paused' end
  )
  from teviq_billing_private.regional_meta_runtime_scope scope where scope.brand_id=p_brand;
$$;

-- The trusted operation retains the original identity on pause. A different
-- workspace or contract needs a separately reviewed migration of the slot.
create function teviq_billing_private.set_regional_meta_runtime_scope(
  p_brand text,p_contract uuid,p_state text,p_review_reference text
) returns text language plpgsql volatile set search_path='' as $$
declare
  scope teviq_billing_private.regional_meta_runtime_scope%rowtype;
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  usage_price text;
  result text;
begin
  if current_setting('transaction_isolation')<>'read committed'
    or p_brand is null or p_brand='teviq' or p_contract is null or p_state is null or p_state not in ('enabled','paused')
    or p_review_reference is null or p_review_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$'
  then return 'scope_unavailable'; end if;

  perform pg_advisory_xact_lock(71224701);
  select * into strict scope from teviq_billing_private.regional_meta_runtime_scope where singleton for update;
  if scope.brand_id is not null and (scope.brand_id,scope.contract_request_id) is distinct from (p_brand,p_contract)
  then return 'scope_conflict'; end if;
  if scope.brand_id is not null and p_state='paused' then
    if (scope.state,scope.review_reference)=(p_state,p_review_reference) then return 'already_assigned'; end if;
    update teviq_billing_private.regional_meta_runtime_scope
      set state='paused',review_reference=p_review_reference,reviewed_at=clock_timestamp() where singleton;
    return 'state_changed';
  end if;

  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and request_id=p_contract;
  if not found then return 'scope_unavailable'; end if;
  usage_price := case contract.currency
    when 'INR' then 'credit-recharge-inr-v2'
    when 'USD' then 'credit-recharge-usd-v1'
  end;
  contract := teviq_billing_private.lock_regional_paid_usage_cap_contract(p_brand,p_contract,contract.currency,usage_price);
  if contract.brand_id is null then return 'scope_unavailable'; end if;
  perform 1 from teviq_billing_private.regional_credit_test_plan_attestations plan
    join teviq_billing_private.regional_credit_contract_terms terms using (commercial_version)
    where plan.provider_plan_id=contract.provider_plan_id
      and plan.commercial_version=contract.commercial_version for share of plan,terms;
  if not found or not teviq_billing_private.regional_meta_scope_review_current(p_brand,p_contract,contract.currency)
  then return 'scope_unavailable'; end if;

  if exists (select from public.billing_orders where brand_id=p_brand and status='pending')
    or exists (select from public.ai_usage_cycles where brand_id=p_brand and period_end>clock_timestamp())
    or exists (select from public.ai_purchased_credit_lots lot
      join public.ai_wallet_recharges recharge on recharge.id=lot.recharge_id
      where recharge.brand_id=p_brand and (lot.available_units>0 or lot.held_units>0))
    or exists (select from public.ai_wallet_reservations where brand_id=p_brand and status in ('reserved','unknown'))
    or exists (select from public.ai_credit_accounts where brand_id=p_brand and (available_subpaise>0 or reserved_subpaise>0))
    or exists (select from public.ai_usage_events event
      where event.brand_id=p_brand and event.status in ('reserved','unknown')
        and not exists (select from teviq_billing_private.regional_funded_admissions admission
          where admission.reservation_id=event.id and admission.brand_id=p_brand))
  then return 'legacy_usage_unresolved'; end if;

  if (scope.brand_id,scope.state,scope.review_reference)=(p_brand,p_state,p_review_reference) then return 'already_assigned'; end if;
  result := case when scope.brand_id is null then 'assigned' else 'state_changed' end;
  update teviq_billing_private.regional_meta_runtime_scope
    set brand_id=p_brand,contract_request_id=p_contract,currency=contract.currency,state=p_state,
      review_reference=p_review_reference,reviewed_at=clock_timestamp()
    where singleton;
  return result;
end;
$$;

-- Call only with advisory lock 71224701 held. The row lock forces a fixed
-- snapshot to abort if it predates the assignment rather than using stale data.
create function teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand text)
returns boolean language plpgsql volatile set search_path='' as $$
declare enrolled_brand text;
begin
  select brand_id into strict enrolled_brand
    from teviq_billing_private.regional_meta_runtime_scope where singleton for share;
  return enrolled_brand is not null and enrolled_brand=p_brand;
end;
$$;

revoke all on function teviq_billing_private.regional_meta_scope_review_current(text,uuid,text),
  teviq_billing_private.read_regional_meta_runtime_scope(text),
  teviq_billing_private.set_regional_meta_runtime_scope(text,uuid,text,text),
  teviq_billing_private.legacy_ai_new_usage_is_fenced(text) from public,anon,authenticated,service_role;

-- Preserve legacy reservation signatures and checks. Only the exact enrolled
-- workspace is denied a new admission, under the same lock as enrollment.
create or replace function public.reserve_ai_usage(
  p_id uuid,p_brand_id text,p_channel text,p_model text,p_reserved_tokens integer,p_global_max_tokens integer
) returns text language plpgsql security definer set search_path=public as $$
declare
  v_limit public.ai_trial_limits%rowtype;
  v_day date := (now() at time zone 'Asia/Kolkata')::date;
  v_calls integer; v_tokens bigint;
begin
  if p_id is null or p_reserved_tokens is null or p_global_max_tokens is null
    or p_reserved_tokens <= 0 or p_global_max_tokens <= 0
    or coalesce(p_channel,'') not in ('widget','whatsapp','instagram') then
    raise exception 'Invalid usage reservation';
  end if;
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand_id) then return 'regional_funding_required'; end if;
  select * into v_limit from public.ai_trial_limits where brand_id=p_brand_id;
  if not found then return 'access_unconfigured'; end if;
  if not v_limit.enabled or v_limit.access_mode='disabled' then return 'access_disabled'; end if;
  if v_limit.access_mode <> 'internal' and (v_limit.starts_at is null or v_limit.ends_at is null
    or now()<v_limit.starts_at or now()>=v_limit.ends_at) then
    return case when v_limit.access_mode='trial' then 'trial_inactive' else 'paid_access_inactive' end;
  end if;
  select count(*),coalesce(sum(coalesce(total_tokens,reserved_tokens)),0)
    into v_calls,v_tokens from public.ai_usage_events where brand_id=p_brand_id and usage_day=v_day;
  if not v_limit.no_cap and (v_calls>=v_limit.max_calls_per_day or v_tokens+p_reserved_tokens>v_limit.max_tokens_per_day) then return 'brand_limit'; end if;
  select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) into v_tokens
    from public.ai_usage_events where usage_day=v_day and not (brand_id = 'teviq' and exists (select 1 from public.ai_trial_limits where brand_id = 'teviq' and access_mode = 'internal'));
  if v_limit.access_mode <> 'internal' and v_tokens+p_reserved_tokens>p_global_max_tokens then return 'global_limit'; end if;
  insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
    values(p_id,p_brand_id,v_day,p_channel,p_model,p_reserved_tokens);
  return 'allowed';
end $$;

create or replace function public.reserve_ai_usage_for_grace(p_id uuid,p_brand text,p_channel text,
 p_model text,p_reserved_tokens integer,p_global_max_tokens integer)
returns text language plpgsql security definer set search_path=public as $$
declare v_limit public.ai_trial_limits%rowtype;
 v_day date:=(now() at time zone 'Asia/Kolkata')::date;
 v_calls integer; v_tokens bigint;
begin
 if p_id is null or p_reserved_tokens is null or p_global_max_tokens is null
   or p_reserved_tokens<=0 or p_global_max_tokens<=0
   or p_channel not in ('widget','whatsapp','instagram') then
   raise exception 'Invalid usage reservation';
 end if;
 perform pg_advisory_xact_lock(71224701);
 if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand) then return 'regional_funding_required'; end if;
 if not public.billing_grace_eligible(p_brand,p_channel) then return 'grace_ineligible'; end if;
 select * into v_limit from public.ai_trial_limits where brand_id=p_brand;
 if not found or not v_limit.enabled or v_limit.access_mode<>'paid' then return 'access_disabled'; end if;
 select count(*),coalesce(sum(coalesce(total_tokens,reserved_tokens)),0)
   into v_calls,v_tokens from public.ai_usage_events
   where brand_id=p_brand and usage_day=v_day;
 if v_calls>=v_limit.max_calls_per_day or v_tokens+p_reserved_tokens>v_limit.max_tokens_per_day then
   return 'brand_limit';
 end if;
 select coalesce(sum(coalesce(total_tokens,reserved_tokens)),0) into v_tokens
   from public.ai_usage_events where usage_day=v_day
   and not (brand_id='teviq' and exists(select 1 from public.ai_trial_limits
     where brand_id='teviq' and access_mode='internal'));
 if v_tokens+p_reserved_tokens>p_global_max_tokens then return 'global_limit'; end if;
 insert into public.ai_usage_events(id,brand_id,usage_day,channel,model,reserved_tokens)
   values(p_id,p_brand,v_day,p_channel,p_model,p_reserved_tokens);
 return 'allowed';
end $$;

-- This compatibility wrapper has a direct service-role caller. Funded AI
-- already takes the same lock through its daily admission before wallet writes.
create or replace function public.reserve_wallet_usage(p_id uuid,p_brand text,p_channel text,p_model text,
  p_max_tokens integer,p_rate bigint)
returns text language plpgsql security definer set search_path='' as $$
begin
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand) then
    if exists (select from public.ai_wallet_reservations where id=p_id and
      (brand_id,channel,model,max_tokens,rate_subpaise_per_million)=(p_brand,p_channel,p_model,p_max_tokens,p_rate))
    then return 'duplicate'; end if;
    return 'regional_funding_required';
  end if;
  return (select outcome from public.reserve_wallet_usage_with_context(p_id,p_brand,p_channel,p_model,p_max_tokens,p_rate));
end;
$$;
