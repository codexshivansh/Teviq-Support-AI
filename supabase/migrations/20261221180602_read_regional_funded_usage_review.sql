-- Private counterpart to scoped platform funded usage review. The authenticated
-- service and its MFA checks are a separate boundary. Internal reservation IDs
-- are safe cursors, while provider and inbox identities remain private.
create function teviq_billing_private.read_regional_funded_usage_review(
  p_actor text,p_brand text,p_after_at timestamptz,p_after_id uuid
) returns jsonb language plpgsql volatile set search_path='' set timezone='UTC' as $$
declare
  scope_expires_at timestamptz;
  observed_at timestamptz;
  review jsonb;
begin
  if current_setting('transaction_isolation')<>'read committed' or p_brand is null or p_brand='teviq'
    or (p_after_at is null)<>(p_after_id is null)
    or (p_after_at is not null and not isfinite(p_after_at))
  then return null; end if;

  -- This existing helper locks the same active verified Platform Owner row
  -- required by the legacy review. Verify and lock the exact workspace grant.
  if not public.lock_platform_owner_for_wallet_refund(p_actor) then return null; end if;
  select scope.expires_at into scope_expires_at
    from public.platform_team_workspace_scopes scope
    where scope.user_id=p_actor and scope.brand_id=p_brand and scope.revoked_at is null
      and scope.granted_at<=statement_timestamp() and scope.expires_at>statement_timestamp()
    order by scope.expires_at desc,scope.id limit 1 for share;
  if not found then return null; end if;
  perform 1 from public.brands where id=p_brand and is_active for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if scope_expires_at<=observed_at then return null; end if;

  with unresolved as materialized (
    select admission.reservation_id,admission.admitted_at,admission.channel,admission.funding_mode,
      admission.currency,admission.usage_price_version,admission.maximum_tokens,admission.rate_subminor_per_token,
      case admission.funding_mode
        when 'paid_included' then admission.maximum_tokens
        when 'paid_included_prepaid' then admission.included_hold_tokens
        else 0
      end as included_held,
      event.status,receipt.total_tokens as recorded_tokens,coalesce(receipt.over_ceiling,false) as over_ceiling,
      receipt.reservation_id is null and (
        event.status='unknown' or dispatch.dispatch_before<=observed_at
      ) as outcome_unknown,
      lots.held as prepaid_held,lots.adjusted as adjusted_prepaid_held,
      case when admission.funding_mode in ('paid_included','paid_included_prepaid')
        and receipt.total_tokens<coalesce(admission.included_hold_tokens,admission.maximum_tokens)
        and not receipt.over_ceiling then exists (
          select from teviq_billing_private.plan_regional_prepaid_funding_returns(
            p_brand,admission.currency,admission.contract_request_id,admission.paid_cycle_payment_id,
            coalesce(admission.paid_admission_sequence,0),
            coalesce(admission.included_hold_tokens,admission.maximum_tokens)-receipt.total_tokens
          ) planned
          join teviq_billing_private.regional_prepaid_adjustments adjustment on adjustment.order_id=planned.order_id
        ) else false end as adjustment_blocks_return
    from teviq_billing_private.regional_funded_admissions admission
    join public.ai_usage_events event on (event.id,event.brand_id,event.channel,event.reserved_tokens)
      =(admission.reservation_id,admission.brand_id,admission.channel,admission.maximum_tokens)
    left join teviq_billing_private.regional_groq_dispatches dispatch on dispatch.reservation_id=admission.reservation_id
    left join teviq_billing_private.regional_groq_receipts receipt
      on (receipt.reservation_id,receipt.dispatch_id)=(dispatch.reservation_id,dispatch.dispatch_id)
    cross join lateral (
      select coalesce(sum(lot.held_tokens),0) as held,
        coalesce(sum(lot.held_tokens) filter(where lot.adjusted),0) as adjusted
      from (
        select allocation.held_tokens,exists (
          select from teviq_billing_private.regional_prepaid_adjustments adjustment where adjustment.order_id=allocation.order_id
        ) as adjusted
        from teviq_billing_private.regional_prepaid_allocations allocation
        join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
        where allocation.reservation_id=admission.reservation_id and allocation.finalized_at is null
          and (issued.brand_id,issued.currency)=(admission.brand_id,admission.currency)
      ) lot
    ) lots
    where admission.brand_id=p_brand and admission.admitted_at<=observed_at
      and event.status in ('reserved','unknown')
      and not exists (select from teviq_billing_private.regional_paid_funding_settlements settled
        where settled.reservation_id=admission.reservation_id)
      and not exists (select from teviq_billing_private.regional_paid_included_settlements settled
        where settled.reservation_id=admission.reservation_id)
  ), matching as materialized (
    select unresolved.* from unresolved
    where outcome_unknown or over_ceiling or adjusted_prepaid_held>0 or adjustment_blocks_return
  ), page as (
    select * from matching
    where p_after_at is null or (admitted_at,reservation_id)>(p_after_at,p_after_id)
    order by admitted_at,reservation_id limit 21
  ), totals as (
    select currency,count(*) as holds,sum(included_held) as included_held,
      sum(prepaid_held) as prepaid_held,sum(prepaid_held*rate_subminor_per_token) as prepaid_subminor_held,
      sum(adjusted_prepaid_held) as adjusted_prepaid_held
    from matching group by currency
  )
  select jsonb_build_object(
    'items',coalesce((
      select jsonb_agg(jsonb_build_object(
        'id',reservation_id,'createdAt',admitted_at,'channel',channel,'fundingMode',funding_mode,
        'status',status,'currency',currency,'usagePriceVersion',usage_price_version,'maximumTokens',maximum_tokens,
        'includedTokensHeld',included_held::text,'prepaidTokensHeld',prepaid_held::text,
        'prepaidSubminorHeld',(prepaid_held*rate_subminor_per_token)::text,
        'adjustedPrepaidTokensHeld',adjusted_prepaid_held::text,
        'recordedTokens',recorded_tokens,'outcomeUnknown',coalesce(outcome_unknown,false),'overCeiling',over_ceiling,
        'adjustmentBlocksReturn',adjustment_blocks_return
      ) order by admitted_at,reservation_id) from page
    ),'[]'::jsonb),
    'totalsByCurrency',coalesce((
      select jsonb_agg(jsonb_build_object(
        'currency',currency,'holdCount',holds::text,'includedTokensHeld',included_held::text,
        'prepaidTokensHeld',prepaid_held::text,'prepaidSubminorHeld',prepaid_subminor_held::text,
        'adjustedPrepaidTokensHeld',adjusted_prepaid_held::text
      ) order by currency) from totals
    ),'[]'::jsonb)
  ) into review;

  if scope_expires_at<=clock_timestamp() then return null; end if;
  return review;
end;
$$;

revoke all on function teviq_billing_private.read_regional_funded_usage_review(text,text,timestamptz,uuid)
  from public,anon,authenticated,service_role;
