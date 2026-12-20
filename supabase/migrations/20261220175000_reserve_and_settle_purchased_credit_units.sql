-- Keep monetary wallet balances and purchased unit balances independent.
alter table public.ai_wallet_reservations
  add column purchased_units_reserved bigint
    check (purchased_units_reserved is null or
      (purchased_units_reserved >= 0 and purchased_units_reserved = max_tokens - included_reserved));
alter table public.ai_usage_funding_corrections
  add column returned_credit_units bigint not null default 0 check (returned_credit_units >= 0);

-- A credit-plan request must commit its daily admission and matched funding
-- hold together, even if an application instance selects an older meter.
create function public.require_credit_plan_funding()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists (select from public.billing_subscriptions
    where brand_id=new.brand_id and plan_version='credit-subscription-inr-v1')
    and not exists (select from public.ai_wallet_reservations
      where id=new.id and brand_id=new.brand_id and channel=new.channel and model=new.model
        and max_tokens=new.reserved_tokens and purchased_units_reserved is not null) then
    raise exception 'Credit plan usage requires an atomic funded reservation';
  end if;
  return null;
end;
$$;
revoke all on function public.require_credit_plan_funding() from public,anon,authenticated,service_role;
create constraint trigger require_credit_plan_funding
  after insert on public.ai_usage_events deferrable initially deferred
  for each row execute function public.require_credit_plan_funding();

create table public.ai_purchased_credit_lots (
  recharge_id uuid primary key references public.ai_wallet_recharges(id),
  available_units bigint not null check (available_units >= 0),
  held_units bigint not null default 0 check (held_units >= 0)
);
create index ai_wallet_recharges_spendable_credit_lots_idx on public.ai_wallet_recharges(brand_id,paid_at,id)
  where credit_units is not null and status='paid' and refund_reversed_at is null and not review_required;
alter table public.ai_purchased_credit_lots enable row level security;
revoke all on public.ai_purchased_credit_lots from public,anon,authenticated,service_role;
grant select on public.ai_purchased_credit_lots to service_role;

create table public.ai_purchased_credit_allocations (
  reservation_id uuid not null references public.ai_wallet_reservations(id),
  recharge_id uuid not null references public.ai_purchased_credit_lots(recharge_id),
  position integer not null check (position > 0),
  held_units bigint not null check (held_units > 0),
  used_units bigint check (used_units >= 0 and used_units <= held_units),
  primary key (reservation_id,recharge_id),
  unique (reservation_id,position)
);
alter table public.ai_purchased_credit_allocations enable row level security;
revoke all on public.ai_purchased_credit_allocations from public,anon,authenticated,service_role;
grant select on public.ai_purchased_credit_allocations to service_role;

-- Append-only effects track every paid-unit charge and included-credit correction.
create table public.ai_purchased_credit_usage_movements (
  id bigint generated always as identity primary key,
  reservation_id uuid not null,
  recharge_id uuid not null,
  reallocated_from uuid references public.ai_wallet_reservations(id),
  units bigint not null,
  occurred_at timestamptz not null default clock_timestamp(),
  foreign key (reservation_id,recharge_id)
    references public.ai_purchased_credit_allocations(reservation_id,recharge_id),
  unique nulls not distinct (reservation_id,recharge_id,reallocated_from),
  check (case when reallocated_from is null then units < 0
    else reallocated_from <> reservation_id and units > 0 end)
);
alter table public.ai_purchased_credit_usage_movements enable row level security;
revoke all on public.ai_purchased_credit_usage_movements from public,anon,authenticated,service_role;
grant select on public.ai_purchased_credit_usage_movements to service_role;

create function public.apply_purchased_credit_payment_movement()
returns trigger language plpgsql set search_path = '' as $$
declare
  workspace text;
begin
  select brand_id into strict workspace from public.ai_wallet_recharges where id=new.recharge_id;
  insert into public.ai_credit_accounts(brand_id) values(workspace) on conflict do nothing;
  perform 1 from public.ai_credit_accounts where brand_id=workspace for update;
  if new.kind='manual_purchase' then
    insert into public.ai_purchased_credit_lots(recharge_id,available_units) values(new.recharge_id,new.units);
  else
    update public.ai_purchased_credit_lots set available_units=0
      where recharge_id=new.recharge_id and held_units=0 and available_units=-new.units;
    if not found then raise exception 'Purchased credit refund exceeds available units'; end if;
  end if;
  return new;
end;
$$;
revoke all on function public.apply_purchased_credit_payment_movement() from public,anon,authenticated,service_role;
create trigger apply_purchased_credit_payment_movement after insert on public.ai_credit_unit_ledger
  for each row execute function public.apply_purchased_credit_payment_movement();

-- The previous migration could record payments and refunds but could not spend
-- them. Install the journal trigger before projecting the existing records.
insert into public.ai_credit_accounts(brand_id)
select distinct r.brand_id from public.ai_credit_unit_ledger m join public.ai_wallet_recharges r on r.id=m.recharge_id
on conflict do nothing;
insert into public.ai_purchased_credit_lots(recharge_id,available_units)
select recharge_id,sum(units) from public.ai_credit_unit_ledger group by recharge_id;

-- All lot operations run under the existing wallet-account lock. Funding reads
-- do not lock recharge rows, which refund/dispute operations lock first.
create function public.spendable_purchased_credit_lots(p_brand text)
returns table(recharge_id uuid,available_units bigint,held_units bigint,paid_at timestamptz)
language sql stable set search_path = '' as $$
  select l.recharge_id,l.available_units,l.held_units,r.paid_at
  from public.ai_purchased_credit_lots l join public.ai_wallet_recharges r on r.id=l.recharge_id
  where r.brand_id=p_brand and r.credit_units is not null and r.status='paid'
    and r.refund_reversed_at is null and not r.review_required;
$$;
revoke all on function public.spendable_purchased_credit_lots(text) from public,anon,authenticated,service_role;

create function public.hold_purchased_credit_units(p_id uuid,p_brand text,p_units bigint)
returns void language plpgsql set search_path = '' as $$
declare
  lot record;
  remaining bigint := p_units;
  quantity bigint;
  lot_position integer := 0;
begin
  for lot in select * from public.spendable_purchased_credit_lots(p_brand)
    where available_units > 0 order by paid_at,recharge_id
  loop
    quantity := least(remaining,lot.available_units);
    lot_position := lot_position + 1;
    update public.ai_purchased_credit_lots
      set available_units=available_units-quantity,held_units=held_units+quantity
      where recharge_id=lot.recharge_id;
    insert into public.ai_purchased_credit_allocations(reservation_id,recharge_id,position,held_units)
      values(p_id,lot.recharge_id,lot_position,quantity);
    remaining := remaining-quantity;
    exit when remaining=0;
  end loop;
  if remaining<>0 then raise exception 'Purchased credit capacity changed under lock'; end if;
end;
$$;
revoke all on function public.hold_purchased_credit_units(uuid,text,bigint) from public,anon,authenticated,service_role;

create function public.settle_purchased_credit_units(p_id uuid,p_held bigint,p_used bigint)
returns void language plpgsql set search_path = '' as $$
declare
  allocation record;
  remaining bigint := p_used;
  total_held bigint := 0;
  consumption bigint;
begin
  for allocation in select * from public.ai_purchased_credit_allocations
    where reservation_id=p_id order by position
  loop
    if allocation.used_units is not null then raise exception 'Purchased credit allocation already settled'; end if;
    consumption := least(remaining,allocation.held_units);
    update public.ai_purchased_credit_lots
      set available_units=available_units+allocation.held_units-consumption,held_units=held_units-allocation.held_units
      where recharge_id=allocation.recharge_id;
    update public.ai_purchased_credit_allocations set used_units=consumption
      where reservation_id=p_id and recharge_id=allocation.recharge_id;
    if consumption>0 then
      insert into public.ai_purchased_credit_usage_movements(reservation_id,recharge_id,units)
        values(p_id,allocation.recharge_id,-consumption);
    end if;
    remaining := remaining-consumption;
    total_held := total_held+allocation.held_units;
  end loop;
  if remaining<>0 or total_held<>p_held then raise exception 'Purchased credit allocation mismatch'; end if;
end;
$$;
revoke all on function public.settle_purchased_credit_units(uuid,bigint,bigint) from public,anon,authenticated,service_role;

create function public.restore_reallocated_purchased_units(p_source uuid,p_charged uuid,p_units bigint)
returns void language plpgsql set search_path = '' as $$
declare
  allocation record;
  remaining bigint := p_units;
  restored bigint;
begin
  -- Restore the last-funded lot first so the original FIFO allocation is preserved.
  for allocation in select * from public.ai_purchased_credit_allocations
    where reservation_id=p_charged and used_units>0 order by position desc
  loop
    restored := least(remaining,allocation.used_units);
    update public.ai_purchased_credit_lots set available_units=available_units+restored
      where recharge_id=allocation.recharge_id;
    update public.ai_purchased_credit_allocations set used_units=used_units-restored
      where reservation_id=p_charged and recharge_id=allocation.recharge_id;
    insert into public.ai_purchased_credit_usage_movements(reservation_id,recharge_id,reallocated_from,units)
      values(p_charged,allocation.recharge_id,p_source,restored);
    remaining := remaining-restored;
    exit when remaining=0;
  end loop;
  if remaining<>0 then raise exception 'Purchased credit reallocation mismatch'; end if;
end;
$$;
revoke all on function public.restore_reallocated_purchased_units(uuid,uuid,bigint) from public,anon,authenticated,service_role;

create or replace function public.reserve_wallet_usage_with_context(
  p_id uuid, p_brand text, p_channel text, p_model text, p_max_tokens integer, p_rate bigint,
  out outcome text, out alert_cycle uuid, out alert_window_end timestamptz
) returns record
language plpgsql set search_path = '' as $$
declare
  usage_cycle public.ai_usage_cycles%rowtype;
  account public.ai_credit_accounts%rowtype;
  bound_subscription uuid;
  included bigint;
  shortfall bigint;
  cost bigint;
  plan text;
  purchased_units boolean;
  available_units numeric;
  held_units numeric;
  grace boolean;
  capacity record;
begin
  if p_max_tokens <= 0 or p_rate <= 0 or p_channel not in ('widget', 'whatsapp', 'instagram') then
    raise exception 'Invalid reservation';
  end if;
  select s.id,s.plan_version into bound_subscription,plan
    from public.billing_subscriptions s where s.brand_id=p_brand for share;
  purchased_units := coalesce(plan='credit-subscription-inr-v1',false);
  grace := public.billing_grace_eligible(p_brand, p_channel);
  if not grace and not public.billing_channel_allowed(p_brand, p_channel) then
    outcome := 'channel_blocked';
    return;
  end if;

  insert into public.ai_credit_accounts (brand_id) values (p_brand) on conflict do nothing;
  select * into account from public.ai_credit_accounts where brand_id = p_brand for update;
  if exists (select 1 from public.ai_wallet_reservations where id = p_id) then
    outcome := 'duplicate';
    return;
  end if;

  if grace then
    select * into usage_cycle from public.ai_usage_cycles where brand_id = p_brand and cycle_kind = 'paid'
      and period_end = (select paid_until from public.billing_subscriptions where brand_id = p_brand)
      for update;
  else
    select * into usage_cycle from public.ai_usage_cycles
      where brand_id = p_brand and period_start <= now() and period_end > now() for update;
  end if;
  if not found then
    outcome := 'cycle_missing';
    return;
  end if;
  if purchased_units and (
    usage_cycle.subscription_id is distinct from bound_subscription
    or (usage_cycle.cycle_kind='paid' and not exists (
      select from public.billing_subscription_payments p
      where p.payment_id=usage_cycle.source_payment_id and p.subscription_id=bound_subscription
        and p.period_start=usage_cycle.period_start and p.period_end=usage_cycle.period_end
    ))
  ) then
    outcome := 'cycle_missing';
    return;
  end if;

  included := case when grace then 0 else
    least(p_max_tokens, usage_cycle.included_allowance - usage_cycle.included_used - usage_cycle.included_reserved) end;
  shortfall := p_max_tokens - included;
  if shortfall > 0 and not grace and not exists (
    select 1 from public.ai_trial_limits where brand_id = p_brand and enabled and access_mode = 'paid'
      and starts_at <= now() and ends_at > now()
  ) then
    outcome := 'included_limit';
    return;
  end if;

  -- The cap valuation is in subpaise for both modes. Only the legacy path
  -- reserves or debits a subpaise balance.
  cost := ceil(shortfall::numeric * p_rate / 1000000);
  if cost > 0 then
    select * into capacity from public.wallet_spending_capacity(p_brand, usage_cycle.id);
    if cost > capacity.daily_remaining then
      outcome := 'daily_spending_cap';
      alert_cycle := usage_cycle.id;
      alert_window_end := capacity.daily_reset_at;
      return;
    end if;
    if cost > capacity.cycle_remaining then
      outcome := 'cycle_spending_cap';
      alert_cycle := usage_cycle.id;
      return;
    end if;
  end if;
  if purchased_units and shortfall>0 then
    -- The existing paid-review trigger also fences prepaid reservations. Do
    -- not emit an insufficient funds alert for a financial review.
    if exists (select from public.ai_wallet_recharges
      where brand_id=p_brand and status='paid' and review_required) then
      outcome := 'insufficient_credit';
      return;
    end if;
    select coalesce(sum(l.available_units),0),coalesce(sum(l.held_units),0)
      into available_units,held_units from public.spendable_purchased_credit_lots(p_brand) l;
    if shortfall>available_units then
      outcome := 'insufficient_credit';
      if shortfall>available_units+held_units then alert_cycle := usage_cycle.id; end if;
      return;
    end if;
  elsif not purchased_units and cost > account.available_subpaise then
    outcome := 'insufficient_credit';
    -- Temporary prepaid holds can reject a request without depleting principal.
    if cost > account.available_subpaise::numeric + account.reserved_subpaise then
      alert_cycle := usage_cycle.id;
    end if;
    return;
  end if;

  update public.ai_usage_cycles set included_reserved = included_reserved + included where id = usage_cycle.id;
  if not purchased_units then
    update public.ai_credit_accounts set available_subpaise = available_subpaise - cost,
      reserved_subpaise = reserved_subpaise + cost where brand_id = p_brand;
  end if;
  insert into public.ai_wallet_reservations (id, brand_id, cycle_id, channel, model, max_tokens,
    included_reserved, credit_reserved_subpaise, rate_subpaise_per_million, grace_reservation,purchased_units_reserved)
  values (p_id,p_brand,usage_cycle.id,p_channel,p_model,p_max_tokens,included,cost,p_rate,grace,
    case when purchased_units then shortfall end);
  if purchased_units and shortfall>0 then
    perform public.hold_purchased_credit_units(p_id,p_brand,shortfall);
  end if;
  outcome := 'allowed';
end;
$$;

create or replace function public.settle_wallet_usage(p_id uuid,p_actual integer)
returns text language plpgsql security definer set search_path = '' as $$
declare
  reservation public.ai_wallet_reservations%rowtype;
  cycle public.ai_usage_cycles%rowtype;
  charged record;
  used_included bigint;
  used_prepaid bigint;
  used_credit bigint;
  credit_release bigint;
  included_release bigint;
  included_reclassified bigint := 0;
  tokens_reclassified bigint;
  corrected_cost bigint;
  returned bigint;
  correction_entry uuid;
  purchased_units boolean;
begin
  select * into reservation from public.ai_wallet_reservations where id=p_id for update;
  if not found then raise exception 'Unknown reservation'; end if;
  if reservation.status='settled' then
    if reservation.actual_tokens=p_actual then return 'already_settled'; end if;
    raise exception 'Conflicting settlement';
  end if;
  if p_actual is null then
    update public.ai_wallet_reservations set status='unknown' where id=p_id;
    return 'unknown';
  end if;
  if p_actual<0 or p_actual>reservation.max_tokens then raise exception 'Usage exceeds reservation'; end if;

  perform 1 from public.ai_credit_accounts where brand_id=reservation.brand_id for update;
  select * into strict cycle from public.ai_usage_cycles
    where id=reservation.cycle_id and brand_id=reservation.brand_id for update;
  used_included := case when reservation.grace_reservation then 0 else least(p_actual,
    reservation.included_reserved + cycle.included_allowance - cycle.included_used - cycle.included_reserved) end;
  used_prepaid := p_actual-used_included;
  purchased_units := reservation.purchased_units_reserved is not null;
  if purchased_units then
    if used_prepaid>reservation.purchased_units_reserved then
      raise exception 'Settlement exceeds purchased credit hold';
    end if;
    perform public.settle_purchased_credit_units(p_id,reservation.purchased_units_reserved,used_prepaid);
  end if;
  used_credit := ceil(used_prepaid::numeric * reservation.rate_subpaise_per_million / 1000000);
  credit_release := reservation.credit_reserved_subpaise-used_credit;
  if credit_release<0 then raise exception 'Settlement exceeds funded reservation'; end if;
  included_release := greatest(0,reservation.included_reserved-used_included);

  -- Return only funds charged while this specific included hold was open.
  -- An upgrade or a new cycle cannot by itself undo earlier paid consumption.
  -- Only settled rows are updated here. Their replay exits before taking the
  -- account lock, and every settlement that changes funding takes that lock.
  if included_release>0 and reservation.funding_held_at is not null and not reservation.grace_reservation then
    for charged in
      select id, prepaid_tokens_used, credit_spent_subpaise, rate_subpaise_per_million
      from public.ai_wallet_reservations
      where brand_id=reservation.brand_id and cycle_id=reservation.cycle_id
        and status='settled' and not grace_reservation and funding_held_at is not null
        and prepaid_tokens_used>0 and settled_at>=reservation.funding_held_at
        and (purchased_units_reserved is not null)=purchased_units
      order by settled_at,id
    loop
      tokens_reclassified := least(included_release-included_reclassified,charged.prepaid_tokens_used);
      corrected_cost := ceil((charged.prepaid_tokens_used-tokens_reclassified)::numeric
        * charged.rate_subpaise_per_million / 1000000);
      returned := charged.credit_spent_subpaise-corrected_cost;
      if returned<0 then raise exception 'Invalid prepaid funding correction'; end if;

      correction_entry := null;
      if purchased_units then
        perform public.restore_reallocated_purchased_units(p_id,charged.id,tokens_reclassified);
      elsif returned>0 then
        insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
        values(gen_random_uuid(),reservation.brand_id,charged.id,'correction',returned,
          'included-usage:'||p_id||':'||charged.id)
        returning id into correction_entry;
      end if;
      insert into public.ai_usage_funding_corrections
        (source_reservation_id,charged_reservation_id,brand_id,included_tokens,returned_subpaise,ledger_entry_id,returned_credit_units)
      values(p_id,charged.id,reservation.brand_id,tokens_reclassified,
        case when purchased_units then 0 else returned end,correction_entry,
        case when purchased_units then tokens_reclassified else 0 end);
      update public.ai_wallet_reservations
      set included_tokens_used=included_tokens_used+tokens_reclassified,
          prepaid_tokens_used=prepaid_tokens_used-tokens_reclassified,
          credit_spent_subpaise=corrected_cost
      where id=charged.id;
      included_reclassified := included_reclassified+tokens_reclassified;
      credit_release := credit_release+returned;
      exit when included_reclassified=included_release;
    end loop;
  end if;

  update public.ai_usage_cycles set included_reserved=included_reserved-reservation.included_reserved,
    included_used=included_used+used_included+included_reclassified where id=cycle.id;
  if not purchased_units then
    update public.ai_credit_accounts set reserved_subpaise=reserved_subpaise-reservation.credit_reserved_subpaise,
      available_subpaise=available_subpaise+credit_release where brand_id=reservation.brand_id;
    if used_credit>0 then
      insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
      values(gen_random_uuid(),reservation.brand_id,p_id,'usage',-used_credit,'usage:'||p_id);
    end if;
  end if;
  update public.ai_wallet_reservations set status='settled',actual_tokens=p_actual,
    included_tokens_used=used_included,prepaid_tokens_used=used_prepaid,
    credit_spent_subpaise=used_credit,settled_at=clock_timestamp() where id=p_id;
  return 'settled';
end $$;

create or replace function public.reverse_verified_full_wallet_recharge_refund(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_currency text,p_gross bigint,p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  original public.ai_credit_ledger%rowtype;
  principal bigint;
  available bigint;
  refunded numeric;
  reversal_id uuid;
  applied timestamptz;
  lot public.ai_purchased_credit_lots%rowtype;
begin
  if p_operator is null or length(btrim(p_operator)) not between 1 and 128 then
    raise exception 'wallet_recharge_refund_operator_invalid';
  end if;
  select * into r from public.ai_wallet_recharges where id=p_recharge and brand_id=p_brand for update;
  if not found then return 'not_found'; end if;
  if r.status <> 'paid' then return 'review_required'; end if;
  if p_order is null or p_payment is null or p_order is distinct from r.provider_order_id
    or p_payment is distinct from r.provider_payment_id or p_currency is distinct from r.currency
    or p_gross is distinct from r.total_paise then raise exception 'wallet_recharge_refund_reversal_identity_mismatch'; end if;
  if r.refund_reversed_at is not null then return 'already_reversed'; end if;
  if not r.review_required then return 'review_required'; end if;
  if exists (select from public.ai_wallet_refund_events
    where recharge_id=p_recharge and provider_payment_id is distinct from p_payment) then
    return 'review_required';
  end if;
  if exists (select from public.ai_wallet_recharge_disputes where recharge_id=p_recharge) then
    return 'dispute_requires_review';
  end if;
  select coalesce(sum(amount_paise),0) into refunded from public.ai_wallet_refund_events
    where recharge_id=p_recharge and provider_payment_id=p_payment and currency=p_currency;
  if refunded <> r.total_paise then return 'incomplete_processed_refunds'; end if;

  if r.credit_units is null then
    select available_subpaise into strict available from public.ai_credit_accounts where brand_id=p_brand for update;
    select * into strict original from public.ai_credit_ledger where brand_id=p_brand and reference='recharge:'||p_recharge;
    principal := r.net_paise * 10000;
    if original.entry_type <> 'deposit' or original.amount_subpaise <> principal then
      raise exception 'wallet_recharge_refund_reversal_deposit_mismatch';
    end if;
    if available < principal then return 'insufficient_available_credit'; end if;

    reversal_id := gen_random_uuid();
    applied := clock_timestamp();
    insert into public.ai_credit_ledger(id,brand_id,entry_type,amount_subpaise,reference)
      values(reversal_id,p_brand,'refund',-principal,'recharge-refund:'||p_recharge);
    update public.ai_credit_accounts set available_subpaise=available-principal where brand_id=p_brand;
    insert into public.ai_wallet_recharge_refund_reversals
      (recharge_id,original_credit_id,reversal_credit_id,operator_user_id,currency,gross_refunded_paise,principal_subpaise,applied_at)
    values(p_recharge,original.id,reversal_id,p_operator,p_currency,p_gross,principal,applied);
  else
    perform 1 from public.ai_credit_accounts where brand_id=p_brand for update;
    select * into strict lot from public.ai_purchased_credit_lots where recharge_id=p_recharge for update;
    if lot.held_units<>0 or lot.available_units<>r.credit_units then
      return 'insufficient_available_credit';
    end if;
    if not exists (select from public.ai_credit_unit_ledger
      where recharge_id=p_recharge and kind='manual_purchase' and units=r.credit_units) then
      raise exception 'wallet_recharge_refund_reversal_deposit_mismatch';
    end if;
    applied := clock_timestamp();
    insert into public.ai_credit_unit_ledger(recharge_id,kind,units,operator_user_id,occurred_at)
      values(p_recharge,'manual_purchase_refund',-r.credit_units,p_operator,applied);
  end if;
  update public.ai_wallet_recharges set refund_reversed_at=applied,review_required=false,review_reason=null,
    updated_at=applied where id=p_recharge;
  return 'reversed';
end;
$$;

-- Apply the same service-only access decision and funding alerts to all automated channels.
create or replace function public.billing_automated_channel_access(p_brand text, p_channel text, p_minimum_subpaise bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  paid_cycle uuid;
  remaining record;
  account public.ai_credit_accounts%rowtype;
  outcome text;
  daily_reset timestamptz;
  purchased_units boolean;
  available_units numeric;
  held_units numeric;
begin
  if coalesce(p_channel, '') not in ('widget', 'whatsapp', 'instagram')
    or p_minimum_subpaise <= 0
    or not exists (select 1 from public.brands where id = p_brand and is_active is distinct from false)
  then return 'channel_not_in_plan'; end if;
  if not public.billing_grace_eligible(p_brand, p_channel) then
    if exists (select 1 from public.billing_subscriptions where brand_id = p_brand and paid_until <= now())
      then return 'channel_not_in_plan'; end if;
    if public.billing_channel_allowed(p_brand, p_channel) then return 'allowed'; end if;
    return 'channel_not_in_plan';
  end if;
  if not exists (
    select 1 from public.ai_trial_limits where brand_id = p_brand and enabled and access_mode = 'paid'
  ) then return 'channel_not_in_plan'; end if;
  if p_minimum_subpaise is null then return 'allowed'; end if;

  select c.id,s.plan_version='credit-subscription-inr-v1' into strict paid_cycle,purchased_units
    from public.billing_subscriptions s
    join public.ai_usage_cycles c on c.subscription_id = s.id and c.brand_id = s.brand_id
      and c.cycle_kind = 'paid' and c.period_end = s.paid_until
    where s.brand_id = p_brand;
  -- Cap edits and reservations use the same account lock. Holds count toward
  -- capacity, but a temporary hold alone is not an insufficient-credit alert.
  select * into account from public.ai_credit_accounts where brand_id = p_brand for update;
  select * into remaining from public.wallet_spending_capacity(p_brand, paid_cycle);
  if remaining.daily_remaining < p_minimum_subpaise then
    outcome := 'daily_spending_cap';
    daily_reset := remaining.daily_reset_at;
  elsif remaining.cycle_remaining < p_minimum_subpaise then
    outcome := 'cycle_spending_cap';
  elsif purchased_units then
    if exists (select from public.ai_wallet_recharges
      where brand_id=p_brand and status='paid' and review_required) then return 'insufficient_credit'; end if;
    select coalesce(sum(l.available_units),0),coalesce(sum(l.held_units),0)
      into available_units,held_units from public.spendable_purchased_credit_lots(p_brand) l;
    -- The admission check is for one billable unit. Full prompt funding is
    -- checked separately by the transaction that acquires the reservation.
    if available_units>0 then return 'allowed'; end if;
    if held_units>0 then return 'insufficient_credit'; end if;
    outcome := 'insufficient_credit';
  elsif coalesce(account.available_subpaise, 0) < p_minimum_subpaise then
    if coalesce(account.available_subpaise::numeric + account.reserved_subpaise, 0) >= p_minimum_subpaise then
      return 'insufficient_credit';
    end if;
    outcome := 'insufficient_credit';
  else
    return 'allowed';
  end if;

  insert into public.ai_wallet_usage_alerts (brand_id, cycle_id, kind, window_ends_at)
  values (p_brand, paid_cycle, outcome, daily_reset) on conflict do nothing;
  return outcome;
end $$;
