create or replace function public.reserve_funded_chat_usage(
  p_id uuid,p_brand text,p_channel text,p_model text,p_max_tokens integer,
  p_global_daily_max integer,p_rate bigint,p_operation uuid,p_origin text,p_attempt integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  outcome text;
  conflict text;
begin
  if p_operation is null or p_origin is null or p_origin not in ('customer','playground')
    or p_attempt is null or p_attempt not between 1 and 2 then
    raise exception 'invalid_chat_usage_operation';
  end if;
  if exists(select from public.ai_wallet_reservations where brand_id=p_brand and channel=p_channel
    and chat_operation_id=p_operation and chat_attempt=p_attempt) then return 'duplicate'; end if;

  -- The legacy and grace admission functions share this transaction lock.
  -- A committed replay can return immediately. Recheck after waiting so the
  -- winner's reservation cannot turn a concurrent replay into a cap denial.
  perform pg_catalog.pg_advisory_xact_lock(71224701);
  if exists(select from public.ai_wallet_reservations where brand_id=p_brand and channel=p_channel
    and chat_operation_id=p_operation and chat_attempt=p_attempt) then return 'duplicate'; end if;

  outcome := public.reserve_funded_ai_usage(p_id,p_brand,p_channel,p_model,p_max_tokens,p_global_daily_max,p_rate);
  if outcome='allowed' then
    update public.ai_wallet_reservations set chat_operation_id=p_operation,chat_origin=p_origin,chat_attempt=p_attempt
      where id=p_id and brand_id=p_brand and channel=p_channel and purchased_units_reserved is not null;
  end if;
  return outcome;
exception when unique_violation then
  get stacked diagnostics conflict = constraint_name;
  if conflict='ai_wallet_credit_chat_attempt_uidx' then
    -- Entering the handler rolls back both funding and daily capacity.
    return 'duplicate';
  end if;
  raise;
end;
$$;
