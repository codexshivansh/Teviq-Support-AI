-- Private funding journal for future combined admission. The usage event is the
-- existing request identity. Posted payment, order and adjustment facts remain separate.
create table teviq_billing_private.regional_prepaid_allocations (
  reservation_id uuid not null references public.ai_usage_events(id),
  order_id uuid not null references teviq_billing_private.regional_prepaid_credits(order_id),
  held_tokens bigint not null check (held_tokens > 0),
  held_at timestamptz not null check (isfinite(held_at)),
  actual_tokens bigint check (actual_tokens between 0 and held_tokens),
  outcome_evidence_sha256 text check (outcome_evidence_sha256 ~ '^[a-f0-9]{64}$'),
  finalized_at timestamptz check (isfinite(finalized_at) and finalized_at >= held_at),
  primary key (reservation_id,order_id),
  check (num_nonnulls(actual_tokens,outcome_evidence_sha256,finalized_at) in (0,3))
);
create index regional_prepaid_allocations_order_idx
  on teviq_billing_private.regional_prepaid_allocations(order_id);
alter table teviq_billing_private.regional_prepaid_allocations enable row level security;
revoke all on teviq_billing_private.regional_prepaid_allocations
  from public, anon, authenticated, service_role;

-- Acquire the usage lock before order locks. A combined multi-lot allocator
-- must lock lots in the same stable order and roll back if any part is denied.
create function teviq_billing_private.hold_regional_prepaid_tokens(
  p_brand text, p_currency text, p_reservation uuid, p_order uuid, p_tokens bigint
) returns text language plpgsql volatile set search_path = ''
as $$
declare
  usage_event public.ai_usage_events%rowtype;
  existing teviq_billing_private.regional_prepaid_allocations%rowtype;
  principal bigint;
begin
  if current_setting('transaction_isolation') <> 'read committed'
    or p_tokens is null or p_tokens <= 0 or p_brand = 'teviq'
  then return 'unavailable'; end if;

  select * into usage_event from public.ai_usage_events
  where id=p_reservation and brand_id=p_brand for update;
  if not found then return 'unavailable'; end if;

  select allocation.* into existing
  from teviq_billing_private.regional_prepaid_allocations allocation
  join teviq_billing_private.regional_prepaid_orders issued on issued.id=allocation.order_id
  where allocation.reservation_id=p_reservation and allocation.order_id=p_order
    and issued.brand_id=p_brand and issued.currency=p_currency;
  if found then
    if existing.held_tokens<>p_tokens then return 'conflict'; end if;
    return case when existing.finalized_at is null then 'already_held' else 'already_finalized' end;
  end if;

  if usage_event.status <> 'reserved' or exists (
    select from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation and finalized_at is not null
  ) then return 'unavailable'; end if;
  if p_tokens::numeric + coalesce((
    select sum(held_tokens) from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation
  ),0) > usage_event.reserved_tokens then return 'usage_budget_exceeded'; end if;

  principal := teviq_billing_private.lock_regional_prepaid_funding_lot(p_brand,p_currency,p_order);
  if principal is null then return 'unavailable'; end if;
  if p_tokens::numeric + coalesce((
    select sum(coalesce(actual_tokens,held_tokens)) from teviq_billing_private.regional_prepaid_allocations
    where order_id=p_order
  ),0) > principal then return 'insufficient_lot_tokens'; end if;

  insert into teviq_billing_private.regional_prepaid_allocations (reservation_id,order_id,held_tokens,held_at)
  values (p_reservation,p_order,p_tokens,clock_timestamp());
  return 'held';
end;
$$;

-- The trusted caller apportions verified actual usage across all sources in
-- its own atomic transaction. Pending/unknown outcomes never call this helper.
-- Settling an existing hold remains possible after a payment adjustment. The
-- original credit and adjustment survive and the lot remains unavailable.
create function teviq_billing_private.finalize_regional_prepaid_tokens(
  p_brand text, p_currency text, p_reservation uuid, p_order uuid, p_actual_tokens bigint, p_evidence_sha256 text
) returns text language plpgsql volatile set search_path = ''
as $$
declare
  allocation teviq_billing_private.regional_prepaid_allocations%rowtype;
begin
  if current_setting('transaction_isolation') <> 'read committed' or p_brand = 'teviq'
    or p_actual_tokens is null or p_actual_tokens < 0
    or p_evidence_sha256 is null or p_evidence_sha256 !~ '^[a-f0-9]{64}$'
  then return 'unavailable'; end if;

  perform 1 from public.ai_usage_events where id=p_reservation and brand_id=p_brand for update;
  if not found then return 'unavailable'; end if;
  perform 1 from teviq_billing_private.regional_prepaid_orders
    where id=p_order and brand_id=p_brand and currency=p_currency for update;
  if not found then return 'unavailable'; end if;
  select * into allocation from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation and order_id=p_order;
  if not found then return 'unavailable'; end if;
  if allocation.finalized_at is not null then
    if (allocation.actual_tokens,allocation.outcome_evidence_sha256)
      is not distinct from (p_actual_tokens,p_evidence_sha256) then return 'already_finalized'; end if;
    return 'conflict';
  end if;
  if p_actual_tokens>allocation.held_tokens or exists (
    select from teviq_billing_private.regional_prepaid_allocations
    where reservation_id=p_reservation and finalized_at is not null
      and outcome_evidence_sha256<>p_evidence_sha256
  ) then return 'conflict'; end if;

  update teviq_billing_private.regional_prepaid_allocations
  set actual_tokens=p_actual_tokens,outcome_evidence_sha256=p_evidence_sha256,finalized_at=clock_timestamp()
  where reservation_id=p_reservation and order_id=p_order;
  return case when p_actual_tokens=0 then 'released' else 'settled' end;
end;
$$;

revoke all on function teviq_billing_private.hold_regional_prepaid_tokens(text,text,uuid,uuid,bigint),
  teviq_billing_private.finalize_regional_prepaid_tokens(text,text,uuid,uuid,bigint,text)
  from public, anon, authenticated, service_role;
