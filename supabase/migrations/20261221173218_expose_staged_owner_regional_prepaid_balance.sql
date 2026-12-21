-- The server chooses the exact workspace contract. The private projection
-- independently verifies current owner, original currency and every lot.
create function public.read_owner_regional_prepaid_balance(p_brand text,p_actor text)
returns jsonb language sql stable security definer set search_path='' as $$
  select teviq_billing_private.read_owner_regional_prepaid_balance(p_brand,p_actor,contract.request_id)
  from teviq_billing_private.regional_credit_contract_reservations contract
  where contract.brand_id=p_brand and contract.workspace_owner_id=p_actor;
$$;
revoke all on function public.read_owner_regional_prepaid_balance(text,text)
  from public,anon,authenticated,service_role;
grant execute on function public.read_owner_regional_prepaid_balance(text,text) to service_role;
