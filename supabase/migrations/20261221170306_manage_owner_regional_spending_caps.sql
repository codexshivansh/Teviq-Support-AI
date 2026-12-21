-- Owner settings for reviewed regional caps. Existing usage and spending
-- admission paths remain separate from this settings transaction.
create function teviq_billing_private.read_owner_regional_cap_context(p_brand text,p_actor text)
returns jsonb language plpgsql volatile set search_path='' as $$
declare
  contract teviq_billing_private.regional_credit_contract_reservations%rowtype;
  price_version text;
  policy jsonb;
begin
  select * into contract from teviq_billing_private.regional_credit_contract_reservations
    where brand_id=p_brand and workspace_owner_id=p_actor;
  if not found then return null; end if;
  price_version := case contract.currency
    when 'INR' then 'credit-recharge-inr-v2'
    when 'USD' then 'credit-recharge-usd-v1'
  end;
  policy := teviq_billing_private.lock_regional_paid_usage_cap_policy(
    p_brand,contract.request_id,contract.currency,price_version
  );
  if policy is null then return null; end if;

  return jsonb_build_object(
    'contractRequestId',contract.request_id,'currency',contract.currency,'usagePriceVersion',price_version,
    'policyRequestId',policy->'requestId','dailyCapSubminor',policy->'dailyCapSubminor',
    'cycleCapSubminor',policy->'cycleCapSubminor','businessTimezone',policy->'businessTimezone'
  );
end;
$$;
revoke all on function teviq_billing_private.read_owner_regional_cap_context(text,text)
  from public,anon,authenticated,service_role;

create function public.read_owner_regional_spending_caps(p_brand text,p_actor text)
returns jsonb language sql volatile security definer set search_path='' as $$
  select teviq_billing_private.read_owner_regional_cap_context(p_brand,p_actor);
$$;

create function public.save_owner_regional_spending_caps(
  p_brand text,p_actor text,p_request uuid,p_contract uuid,p_expected_policy uuid,
  p_daily bigint,p_cycle bigint,p_timezone text
) returns text language plpgsql volatile security definer set search_path='' as $$
declare
  context jsonb;
begin
  context := teviq_billing_private.read_owner_regional_cap_context(p_brand,p_actor);
  if context is null then return 'policy_unavailable'; end if;
  if p_request is null then return 'invalid_policy'; end if;
  if (context->>'contractRequestId')::uuid is distinct from p_contract then return 'policy_changed'; end if;

  -- Lost-response replay uses the original idempotency key. The private append
  -- function compares the entire original decision, even if since superseded.
  if not exists (
    select from teviq_billing_private.regional_paid_usage_cap_policies
    where request_id=p_request and brand_id=p_brand
  ) and (context->>'policyRequestId')::uuid is distinct from p_expected_policy
  then return 'policy_changed'; end if;

  return teviq_billing_private.record_regional_paid_usage_cap_policy(
    p_brand,p_actor,p_request,p_contract,context->>'currency',context->>'usagePriceVersion',p_daily,p_cycle,p_timezone
  );
end;
$$;

revoke all on function public.read_owner_regional_spending_caps(text,text),
  public.save_owner_regional_spending_caps(text,text,uuid,uuid,uuid,bigint,bigint,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_owner_regional_spending_caps(text,text),
  public.save_owner_regional_spending_caps(text,text,uuid,uuid,uuid,bigint,bigint,text) to service_role;
