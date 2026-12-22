-- Permit a durable legacy Website operation ID on future funded reservations.
-- Credit reports continue to select only purchased-credit reservations.
alter table public.ai_wallet_reservations
  drop constraint credit_chat_operation_terms,
  add constraint credit_chat_operation_terms check (
    (chat_operation_id is null and chat_origin is null and chat_attempt is null) or
    (chat_operation_id is not null and chat_origin is not null and chat_origin in ('customer','playground')
      and chat_attempt is not null and chat_attempt between 1 and 2
      and (purchased_units_reserved is not null or (channel='widget' and chat_origin='customer')))
  );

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
      where id=p_id and brand_id=p_brand and channel=p_channel
        and (purchased_units_reserved is not null or (
          p_channel='widget' and p_origin='customer' and exists (
            select from teviq_billing_private.widget_chat_operations operation
            where operation.id=p_operation and operation.brand_id=p_brand
          )
        ));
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
