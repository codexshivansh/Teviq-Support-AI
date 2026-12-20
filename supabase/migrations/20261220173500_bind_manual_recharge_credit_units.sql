-- The order records the agreed quantity and money independently. Existing INR
-- wallet orders and the legacy minimum retain their current denomination.
alter table public.ai_wallet_recharges
  add column credit_price_version text,
  add column credit_units bigint,
  add column credit_tax_bps integer,
  drop constraint ai_wallet_recharges_net_paise_check,
  add constraint wallet_recharge_pricing_shape check (
    (credit_price_version is null and credit_units is null and credit_tax_bps is null and net_paise >= 10000)
    or (
      credit_price_version is not null and credit_price_version ~ '^credit-recharge-[a-z0-9-]{1,60}$'
      and credit_units is not null and credit_units between 1000 and 2147483000 and credit_units % 1000 = 0
      and credit_tax_bps is not null and credit_tax_bps between 0 and 10000
      and net_paise between 1 and 2147483647
      and tax_paise = round(net_paise::numeric * credit_tax_bps / 10000)
    )
  );

create table public.ai_credit_unit_ledger (
  recharge_id uuid not null references public.ai_wallet_recharges(id),
  kind text not null check (kind in ('manual_purchase', 'manual_purchase_refund')),
  units bigint not null,
  operator_user_id text,
  occurred_at timestamptz not null default clock_timestamp(),
  primary key (recharge_id,kind),
  check (
    (kind = 'manual_purchase' and units > 0 and operator_user_id is null)
    or (kind = 'manual_purchase_refund' and units < 0 and operator_user_id is not null
      and length(btrim(operator_user_id)) between 1 and 128)
  )
);
alter table public.ai_credit_unit_ledger enable row level security;
revoke all on public.ai_credit_unit_ledger from public,anon,authenticated,service_role;
grant select on public.ai_credit_unit_ledger to service_role;

create function public.protect_manual_recharge_credit_terms()
returns trigger language plpgsql set search_path = '' as $$
declare
  plan text;
begin
  if tg_op = 'INSERT' then
    select plan_version into plan from public.billing_subscriptions where brand_id=new.brand_id for share;
    if (new.credit_units is not null) <> coalesce(plan='credit-subscription-inr-v1',false) then
      raise exception 'Incompatible credit recharge contract';
    end if;
    if new.credit_units is not null and (new.status <> 'intent' or new.provider_order_id is not null) then
      raise exception 'Credit recharge must start as a local intent';
    end if;
  elsif (old.credit_units is not null or new.credit_units is not null) and
    (old.id,old.brand_id,old.owner_user_id,old.credit_units,old.credit_price_version,old.credit_tax_bps,
      old.net_paise,old.tax_paise,old.total_paise,old.currency)
    is distinct from
    (new.id,new.brand_id,new.owner_user_id,new.credit_units,new.credit_price_version,new.credit_tax_bps,
      new.net_paise,new.tax_paise,new.total_paise,new.currency) then
    raise exception 'Credit recharge terms are immutable';
  elsif old.credit_units is not null then
    if (old.provider_order_id is not null and old.provider_order_id is distinct from new.provider_order_id)
      or (old.provider_payment_id is not null and old.provider_payment_id is distinct from new.provider_payment_id)
      or (old.status in ('paid','refunded') and old.status <> new.status)
      or (old.refund_reversed_at is not null and old.refund_reversed_at is distinct from new.refund_reversed_at) then
      raise exception 'Bound credit recharge evidence is immutable';
    end if;
    if new.status = 'paid' and old.status <> 'paid' and not exists (
      select from public.ai_credit_unit_ledger
      where recharge_id=new.id and kind='manual_purchase' and units=new.credit_units
    ) then
      raise exception 'Credit recharge payment requires the matching ledger entry';
    end if;
    if new.refund_reversed_at is not null and old.refund_reversed_at is null and not exists (
      select from public.ai_credit_unit_ledger
      where recharge_id=new.id and kind='manual_purchase_refund' and units=-new.credit_units
    ) then
      raise exception 'Credit recharge refund requires the matching ledger entry';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.protect_manual_recharge_credit_terms() from public,anon,authenticated,service_role;
create trigger protect_manual_recharge_credit_terms
  before insert or update of id,brand_id,owner_user_id,credit_units,credit_price_version,credit_tax_bps,
    net_paise,tax_paise,total_paise,currency,status,provider_order_id,provider_payment_id,refund_reversed_at
  on public.ai_wallet_recharges
  for each row execute function public.protect_manual_recharge_credit_terms();

create function public.reserve_workspace_recharge_intent(
  p_brand text,p_actor text,p_recharge uuid,p_net bigint,p_tax bigint,p_total bigint,
  p_credit_units bigint,p_price_version text,p_tax_bps integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  recharge public.ai_wallet_recharges%rowtype;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand for update;
  if not found then return null; end if;

  perform 1 from public.brands where id = p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor, p_brand) is distinct from 'owner' then
    return null;
  end if;

  if (p_credit_units is not null) <> (subscription.plan_version = 'credit-subscription-inr-v1') then
    return jsonb_build_object('outcome','incompatible_recharge_terms');
  end if;
  if p_credit_units is not null and (subscription.review_required or subscription.renewal_charge_review_required
      or subscription.subscription_refund_review_required) then
    return jsonb_build_object('outcome','subscription_requires_review');
  end if;
  if subscription.paid_until is null or (
    subscription.paid_until <= clock_timestamp()
    and not coalesce(public.billing_grace_eligible(p_brand, 'widget'), false)
    and not coalesce(public.billing_grace_eligible(p_brand, 'whatsapp'), false)
    and not coalesce(public.billing_grace_eligible(p_brand, 'instagram'), false)
  ) then
    return jsonb_build_object('outcome','paid_subscription_required');
  end if;

  select * into recharge from public.ai_wallet_recharges
    where brand_id = p_brand and status in ('intent', 'order_created') for update;
  if found then
    return jsonb_build_object('outcome','existing','recharge',to_jsonb(recharge));
  end if;

  insert into public.ai_wallet_recharges
    (id,brand_id,owner_user_id,net_paise,tax_paise,total_paise,credit_units,credit_price_version,credit_tax_bps)
  values (p_recharge,p_brand,p_actor,p_net,p_tax,p_total,p_credit_units,p_price_version,p_tax_bps);
  return jsonb_build_object('outcome','reserved');
end;
$$;

revoke all on function public.reserve_workspace_recharge_intent(text,text,uuid,bigint,bigint,bigint,bigint,text,integer)
  from public,anon,authenticated,service_role;

create or replace function public.reserve_workspace_owner_recharge(
  p_brand text,p_actor text,p_recharge uuid,p_net bigint,p_tax bigint,p_total bigint
) returns jsonb language sql security definer set search_path = '' as $$
  select public.reserve_workspace_recharge_intent(p_brand,p_actor,p_recharge,p_net,p_tax,p_total,null,null,null);
$$;

create function public.reserve_workspace_owner_credit_recharge(
  p_brand text,p_actor text,p_recharge uuid,p_net bigint,p_tax bigint,p_total bigint,
  p_credit_units bigint,p_price_version text,p_tax_bps integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if p_credit_units is null or p_price_version is null or p_tax_bps is null then
    raise exception 'Missing credit recharge terms';
  end if;
  return public.reserve_workspace_recharge_intent(
    p_brand,p_actor,p_recharge,p_net,p_tax,p_total,p_credit_units,p_price_version,p_tax_bps);
end;
$$;
revoke all on function public.reserve_workspace_owner_credit_recharge(text,text,uuid,bigint,bigint,bigint,bigint,text,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_workspace_owner_credit_recharge(text,text,uuid,bigint,bigint,bigint,bigint,text,integer)
  to service_role;

create or replace function public.post_verified_wallet_recharge(
  p_recharge uuid,p_brand text,p_order text,p_payment text,p_amount bigint,p_currency text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  r public.ai_wallet_recharges%rowtype;
  result text;
begin
  select * into r from public.ai_wallet_recharges where id=p_recharge for update;
  if not found or r.brand_id is distinct from p_brand then raise exception 'Recharge not found'; end if;
  if r.status='paid' then
    if r.provider_order_id=p_order and r.provider_payment_id=p_payment and
        r.total_paise=p_amount and r.currency=p_currency then return 'already_posted'; end if;
    raise exception 'Conflicting captured payment';
  end if;
  if r.review_required then raise exception 'Recharge requires review'; end if;
  if r.status<>'order_created' or r.provider_order_id is distinct from p_order
    or p_order is null or p_payment is null or p_payment !~ '^pay_[A-Za-z0-9]+$'
    or p_amount is distinct from r.total_paise or p_currency is distinct from r.currency then
    raise exception 'Payment evidence mismatch';
  end if;

  if r.credit_units is null then
    result := public.post_wallet_credit(gen_random_uuid(),r.brand_id,'recharge:'||r.id,r.net_paise*10000);
    if result is null or result not in ('posted','already_posted') then raise exception 'Credit posting failed'; end if;
  else
    insert into public.ai_credit_unit_ledger(recharge_id,kind,units) values(r.id,'manual_purchase',r.credit_units);
  end if;
  update public.ai_wallet_recharges set status='paid',provider_payment_id=p_payment,
    paid_at=now(),updated_at=now() where id=r.id;
  return 'posted';
end;
$$;

-- The common refund path still checks the original order, payment, currency,
-- exact sum of processed refunds and unresolved disputes before reversing either denomination.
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
    -- Quantity spending remains gated until reservations track each purchase lot.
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
