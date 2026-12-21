-- This history describes original signed Test Mode payment evidence.
-- It does not issue fiscal invoices, credit notes or settlement records.
create index regional_paid_mandate_history_workspace_idx
  on teviq_billing_private.regional_paid_mandates(brand_id);

create function public.read_owner_regional_payment_evidence(p_brand text,p_actor text)
returns jsonb language plpgsql stable security definer set search_path = '' set timezone = 'UTC' as $$
declare
  result jsonb;
begin
  if p_brand is null or p_brand='' or p_brand='teviq'
    or public.workspace_team_role(p_actor,p_brand) is distinct from 'owner'
  then return null; end if;

  with candidates as (
    select cycle.period_start,cycle.period_end,cycle.provider_paid_at,cycle.payment_id,
      cycle.currency,mandate.net_minor,mandate.tax_minor,cycle.total_minor
    from teviq_billing_private.regional_paid_mandates mandate
    join teviq_billing_private.regional_paid_cycles cycle
      on cycle.provider_subscription_id=mandate.provider_subscription_id
      and (cycle.currency,cycle.total_minor)=(mandate.currency,mandate.total_minor)
    join teviq_billing_private.regional_subscription_charge_receipts receipt
      on (receipt.payment_id,receipt.invoice_id,receipt.provider_subscription_id,receipt.currency,receipt.total_minor)
      =(cycle.payment_id,cycle.invoice_id,cycle.provider_subscription_id,cycle.currency,cycle.total_minor)
      and cycle.receipt_reference='sha256:'||receipt.body_digest
    join teviq_billing_private.regional_credit_contract_reservations contract
      on (contract.brand_id,contract.currency,contract.commercial_version,contract.provider_plan_id)
      =(mandate.brand_id,mandate.currency,mandate.commercial_version,mandate.provider_plan_id)
      and contract.terms->'amountMinor'=to_jsonb(mandate.net_minor)
    where mandate.brand_id=p_brand and cycle.provider_paid_at<=statement_timestamp()
    order by cycle.provider_paid_at desc,cycle.payment_id desc
    limit 26
  ), bounded as (
    select *,row_number() over(order by provider_paid_at desc,payment_id desc) as position
    from candidates
  )
  select jsonb_build_object(
    'payments',coalesce(jsonb_agg(jsonb_build_object(
      'currency',currency,'netMinor',net_minor,'taxMinor',tax_minor,'totalMinor',total_minor,
      'periodStart',period_start,'periodEnd',period_end,'paidAt',provider_paid_at
    ) order by position) filter(where position<=25),'[]'::jsonb),
    'hasOlderPayments',count(*)>25
  ) into result from bounded;
  return result;
end;
$$;

revoke all on function public.read_owner_regional_payment_evidence(text,text) from public,anon,authenticated,service_role;
grant execute on function public.read_owner_regional_payment_evidence(text,text) to service_role;
