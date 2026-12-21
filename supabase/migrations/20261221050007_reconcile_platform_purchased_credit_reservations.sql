-- Reconcile projected holds and settled usage against the exact funding rows.
create index ai_purchased_credit_allocations_recharge_idx
  on public.ai_purchased_credit_allocations(recharge_id);
create index ai_wallet_reservations_purchased_credit_brand_idx
  on public.ai_wallet_reservations(brand_id) where purchased_units_reserved>0;

create or replace function public.read_platform_wallet_ledger(p_actor text, p_brand_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  scope public.platform_team_workspace_scopes%rowtype;
  observed_at timestamptz;
  ledger jsonb;
  credits_consistent boolean;
begin
  perform 1 from public.platform_team_members
  where user_id=p_actor and status='active' and role='platform_owner' and verified_at<=statement_timestamp()
  for share;
  if not found then return null; end if;

  select * into scope from public.platform_team_workspace_scopes
  where user_id=p_actor and brand_id=p_brand_id and revoked_at is null
    and granted_at<=statement_timestamp() and expires_at>statement_timestamp()
  order by expires_at desc,id limit 1 for share;
  if not found then return null; end if;

  perform 1 from public.brands where id=p_brand_id and is_active is true for share;
  if not found then return null; end if;
  observed_at := clock_timestamp();
  if scope.expires_at<=observed_at then return null; end if;

  -- The lifetime purchase reconciliation and the legacy wallet projection share
  -- one statement snapshot. Check each order so discrepancies cannot offset.
  with credit_recharges as materialized (
    select r.id,r.credit_units,r.status,r.review_required,r.refund_reversed_at,
      l.recharge_id is not null as has_lot,
      coalesce(l.available_units,0) as available,coalesce(l.held_units,0) as held
    from public.ai_wallet_recharges r
    left join public.ai_purchased_credit_lots l on l.recharge_id=r.id
    where r.brand_id=p_brand_id and (r.credit_units is not null or l.recharge_id is not null)
  ), credit_allocations as materialized (
    select a.recharge_id,a.reservation_id,a.held_units,a.used_units,usage.net_used,
      r.brand_id=p_brand_id and coalesce(r.purchased_units_reserved,0)>=a.held_units
        and (a.used_units is null)=(r.status in ('reserved','unknown'))
        and usage.net_used=coalesce(a.used_units,0) as consistent
    from credit_recharges o
    join public.ai_purchased_credit_allocations a on a.recharge_id=o.id
    join public.ai_wallet_reservations r on r.id=a.reservation_id
    cross join lateral (
      select coalesce(-sum(m.units),0) as net_used
      from public.ai_purchased_credit_usage_movements m
      where m.reservation_id=a.reservation_id and m.recharge_id=a.recharge_id
    ) usage
  ), allocations_by_order as (
    select recharge_id,coalesce(sum(held_units) filter(where used_units is null),0) as open_units,
      sum(net_used) as used,bool_and(consistent) as consistent
    from credit_allocations group by recharge_id
  ), allocations_by_request as (
    select reservation_id,sum(held_units) as allocated,sum(net_used) as used
    from credit_allocations group by reservation_id
  ), credit_orders as (
    select o.*,payments.purchased,payments.refunded,coalesce(a.used,0) as used,
      coalesce(a.open_units,0) as open_units,coalesce(a.consistent,true) as allocations_consistent
    from credit_recharges o
    left join allocations_by_order a on a.recharge_id=o.id
    cross join lateral (
      select coalesce(sum(j.units) filter(where j.kind='manual_purchase'),0) as purchased,
        coalesce(-sum(j.units) filter(where j.kind='manual_purchase_refund'),0) as refunded
      from public.ai_credit_unit_ledger j where j.recharge_id=o.id
    ) payments
  ), purchased_credits as (
    select count(*) as orders,
      coalesce(bool_and(case when status='paid' and credit_units is not null then
        has_lot and purchased=credit_units and used>=0
        and refunded=(case when refund_reversed_at is null then 0 else credit_units end)
        and purchased-refunded-used=available::numeric+held and held=open_units
        and allocations_consistent
        else not has_lot and purchased=0 and refunded=0
      end),true) as consistent,
      coalesce(sum(purchased),0)::text as purchased_units,
      coalesce(sum(refunded),0)::text as refunded_units,
      coalesce(sum(used),0)::text as used_units,
      coalesce(sum(available) filter(where not review_required),0)::text as available_units,
      coalesce(sum(available) filter(where review_required),0)::text as review_units,
      coalesce(sum(held),0)::text as held_units
    from credit_orders
  ) select jsonb_build_object(
    'brandId',p_brand_id,
    'currency','INR',
    'availableSubpaise',coalesce(account.available_subpaise,0)::text,
    'reservedSubpaise',coalesce(account.reserved_subpaise,0)::text,
    'depositsSubpaise',coalesce(postings.deposits,0)::text,
    'usageSubpaise',coalesce(postings.usage,0)::text,
    'refundsSubpaise',coalesce(postings.refunds,0)::text,
    'correctionsSubpaise',coalesce(postings.corrections,0)::text
  ) || case when pc.orders>0 or exists (
    select from public.billing_subscriptions
    where brand_id=p_brand_id and plan_version='credit-subscription-inr-v1'
  ) then jsonb_build_object(
    'scopeExpiresAt',scope.expires_at,
    'purchasedCredit',jsonb_build_object(
      'purchasedUnits',pc.purchased_units,'refundedUnits',pc.refunded_units,'usedUnits',pc.used_units,
      'availableUnits',pc.available_units,'reviewUnits',pc.review_units,'heldUnits',pc.held_units,
      'purchaseFundingUnderReview',exists (
        select from public.ai_wallet_recharges
        where brand_id=p_brand_id and status='paid' and review_required
      )
    )
  ) else '{}'::jsonb end,
  pc.consistent and not exists (
    select from public.ai_wallet_reservations r
    left join allocations_by_request a on a.reservation_id=r.id
    where r.brand_id=p_brand_id and r.purchased_units_reserved>0
      and (r.purchased_units_reserved<>coalesce(a.allocated,0)
        or (r.status='settled' and r.prepaid_tokens_used is distinct from coalesce(a.used,0)))
  ) into ledger,credits_consistent
  from purchased_credits pc
  cross join (
    select sum(amount_subpaise) filter (where entry_type='deposit') as deposits,
      sum(amount_subpaise) filter (where entry_type='usage') as usage,
      sum(amount_subpaise) filter (where entry_type='refund') as refunds,
      sum(amount_subpaise) filter (where entry_type='correction') as corrections
    from public.ai_credit_ledger
    where brand_id=p_brand_id and created_at between observed_at-interval '720 hours' and observed_at
  ) postings
  left join public.ai_credit_accounts account on account.brand_id=p_brand_id;

  if scope.expires_at<=clock_timestamp() then return null; end if;
  if not credits_consistent then raise exception 'inconsistent_purchased_credit_ledger'; end if;
  insert into public.platform_team_workspace_access_audit
    (actor_user_id,actor_role,brand_id,scope_id,action,accessed_at)
  values (p_actor,'platform_owner',p_brand_id,scope.id,'workspace.wallet_ledger.read',observed_at);
  return ledger;
end;
$$;

revoke all on function public.read_platform_wallet_ledger(text,text) from public,anon,authenticated;
grant execute on function public.read_platform_wallet_ledger(text,text) to service_role;
