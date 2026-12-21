-- Use the same lock order as regional enrollment and admission. A paused
-- or stale regional workspace stays fenced. The legacy delivery deadline
-- already calls the shared billing decision even during cached replay.

create or replace function public.claim_widget_chat_operation(
  p_brand text,p_customer text,p_request uuid,p_fingerprint text,p_expires_at timestamptz
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  operation teviq_billing_private.widget_chat_operations%rowtype;
begin
  if p_customer is null or p_customer !~ '^widget_[0-9a-f-]{36}$' or p_request is null or
    p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' or p_expires_at is null or
    p_expires_at<=statement_timestamp() or p_expires_at>statement_timestamp()+interval '24 hours' then
    raise exception 'invalid_widget_operation';
  end if;
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand) then
    return jsonb_build_object('state','unavailable');
  end if;
  perform 1 from public.brands where id=p_brand and is_active for share;
  if not found then return jsonb_build_object('state','unavailable'); end if;
  if exists(select from teviq_billing_private.erased_widget_sessions where brand_id=p_brand
    and customer_digest=sha256(convert_to(p_customer,'UTF8')) and expires_at>statement_timestamp()) then
    return jsonb_build_object('state','erased');
  end if;
  insert into teviq_billing_private.widget_chat_operations(brand_id,customer_id,request_id,request_fingerprint,expires_at)
  values(p_brand,p_customer,p_request,p_fingerprint,p_expires_at)
  on conflict (brand_id,customer_id,request_id) do nothing returning * into operation;
  if found then return jsonb_build_object('state','started','id',operation.id); end if;

  select * into strict operation from teviq_billing_private.widget_chat_operations
    where brand_id=p_brand and customer_id=p_customer and request_id=p_request;
  if operation.regional_session_version is not null then return jsonb_build_object('state','unavailable'); end if;
  if operation.request_fingerprint<>p_fingerprint or operation.expires_at<>p_expires_at then
    return jsonb_build_object('state','conflict');
  end if;
  if operation.response is null then return jsonb_build_object('state','processing'); end if;
  return jsonb_build_object('state','completed','status',operation.response_status,'body',operation.response);
end;
$$;

create or replace function public.finish_widget_chat_operation(
  p_id uuid,p_brand text,p_customer text,p_response jsonb,p_status integer
) returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_response is null or p_status is null then raise exception 'invalid_widget_response'; end if;
  perform pg_advisory_xact_lock(71224701);
  if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand) then return false; end if;
  update teviq_billing_private.widget_chat_operations set response=p_response,response_status=p_status
    where id=p_id and brand_id=p_brand and customer_id=p_customer and response is null
      and expires_at>statement_timestamp() and regional_session_version is null;
  return found;
end;
$$;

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
  if p_channel='widget' then
    perform pg_advisory_xact_lock(71224701);
    if teviq_billing_private.legacy_ai_new_usage_is_fenced(p_brand) then
      return 'channel_not_in_plan';
    end if;
  end if;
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
