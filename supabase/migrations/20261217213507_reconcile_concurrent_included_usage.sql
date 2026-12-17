-- Capture when new holds are acquired under the wallet lock. Older rows do
-- not have authoritative ordering evidence and keep their original funding.
alter table public.ai_wallet_reservations add column funding_held_at timestamptz;
alter table public.ai_wallet_reservations alter column funding_held_at set default clock_timestamp();

create index ai_wallet_reservations_prepaid_settlement_idx
  on public.ai_wallet_reservations(brand_id, cycle_id, settled_at, id)
  where status='settled' and not grace_reservation and funding_held_at is not null and prepaid_tokens_used>0;

create table public.ai_usage_funding_corrections (
  source_reservation_id uuid not null references public.ai_wallet_reservations(id),
  charged_reservation_id uuid not null references public.ai_wallet_reservations(id),
  brand_id text not null references public.brands(id),
  included_tokens bigint not null check(included_tokens>0),
  returned_subpaise bigint not null check(returned_subpaise>=0),
  ledger_entry_id uuid references public.ai_credit_ledger(id),
  created_at timestamptz not null default clock_timestamp(),
  primary key(source_reservation_id, charged_reservation_id),
  check(source_reservation_id<>charged_reservation_id),
  check((returned_subpaise>0)=(ledger_entry_id is not null))
);
alter table public.ai_usage_funding_corrections enable row level security;
revoke all on public.ai_usage_funding_corrections from public, anon, authenticated, service_role;
grant select on public.ai_usage_funding_corrections to service_role;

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
      order by settled_at,id
    loop
      tokens_reclassified := least(included_release-included_reclassified,charged.prepaid_tokens_used);
      corrected_cost := ceil((charged.prepaid_tokens_used-tokens_reclassified)::numeric
        * charged.rate_subpaise_per_million / 1000000);
      returned := charged.credit_spent_subpaise-corrected_cost;
      if returned<0 then raise exception 'Invalid prepaid funding correction'; end if;

      correction_entry := null;
      if returned>0 then
        insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
        values(gen_random_uuid(),reservation.brand_id,charged.id,'correction',returned,
          'included-usage:'||p_id||':'||charged.id)
        returning id into correction_entry;
      end if;
      insert into public.ai_usage_funding_corrections
        (source_reservation_id,charged_reservation_id,brand_id,included_tokens,returned_subpaise,ledger_entry_id)
      values(p_id,charged.id,reservation.brand_id,tokens_reclassified,returned,correction_entry);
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
  update public.ai_credit_accounts set reserved_subpaise=reserved_subpaise-reservation.credit_reserved_subpaise,
    available_subpaise=available_subpaise+credit_release where brand_id=reservation.brand_id;
  if used_credit>0 then
    insert into public.ai_credit_ledger(id,brand_id,reservation_id,entry_type,amount_subpaise,reference)
    values(gen_random_uuid(),reservation.brand_id,p_id,'usage',-used_credit,'usage:'||p_id);
  end if;
  update public.ai_wallet_reservations set status='settled',actual_tokens=p_actual,
    included_tokens_used=used_included,prepaid_tokens_used=used_prepaid,
    credit_spent_subpaise=used_credit,settled_at=clock_timestamp() where id=p_id;
  return 'settled';
end $$;

-- The settled projection includes any funding corrections. Fall back to the
-- original debit for legacy rows without an audited split, while pending holds
-- still count in full. Keep the usage day anchored to the original request.
create or replace function public.wallet_spending_capacity(p_brand text, p_cycle uuid)
returns table(daily_remaining numeric, cycle_remaining numeric, daily_reset_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  policy public.ai_spending_policies%rowtype;
  business_day date;
  day_start timestamptz;
  spent numeric;
begin
  select * into policy from public.ai_spending_policies where brand_id=p_brand;
  if found and policy.daily_cap_subpaise is not null then
    business_day := (now() at time zone policy.business_timezone)::date;
    day_start := business_day::timestamp at time zone policy.business_timezone;
    daily_reset_at := (business_day+1)::timestamp at time zone policy.business_timezone;
    select coalesce(sum(case when r.status='settled' then coalesce(r.credit_spent_subpaise,-l.amount_subpaise,0)
      else r.credit_reserved_subpaise end),0) into spent
      from public.ai_wallet_reservations r
      left join public.ai_credit_ledger l on l.brand_id=r.brand_id and l.reservation_id=r.id
        and l.entry_type='usage' and r.status='settled' and r.credit_spent_subpaise is null
      where r.brand_id=p_brand and r.created_at>=day_start and r.created_at<daily_reset_at;
    daily_remaining := greatest(0,policy.daily_cap_subpaise-spent);
  end if;
  if policy.cycle_cap_subpaise is not null and p_cycle is not null then
    select coalesce(sum(case when r.status='settled' then coalesce(r.credit_spent_subpaise,-l.amount_subpaise,0)
      else r.credit_reserved_subpaise end),0) into spent
      from public.ai_wallet_reservations r
      left join public.ai_credit_ledger l on l.brand_id=r.brand_id and l.reservation_id=r.id
        and l.entry_type='usage' and r.status='settled' and r.credit_spent_subpaise is null
      where r.brand_id=p_brand and r.cycle_id=p_cycle;
    cycle_remaining := greatest(0,policy.cycle_cap_subpaise-spent);
  end if;
  return next;
end $$;
