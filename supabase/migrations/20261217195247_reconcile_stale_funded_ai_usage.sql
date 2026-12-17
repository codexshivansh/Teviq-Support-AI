-- The live and operator paths lock the daily event before the wallet reservation.
-- A delayed completion can then settle a previously unknown outcome atomically.
create or replace function public.settle_funded_ai_usage(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  e public.ai_usage_events%rowtype;
  r public.ai_wallet_reservations%rowtype;
begin
  if p_total is not null and (p_prompt is null or p_completion is null or
      p_prompt < 0 or p_completion < 0 or p_prompt::bigint + p_completion <> p_total) then
    raise exception 'Invalid provider usage';
  end if;

  select * into strict e from public.ai_usage_events where id = p_id for update;
  select * into strict r from public.ai_wallet_reservations where id = p_id and brand_id = e.brand_id for update;
  if r.status = 'settled' then
    if p_total is null then return 'already_settled'; end if;
    if e.status = 'completed' and (e.prompt_tokens, e.completion_tokens, e.total_tokens, r.actual_tokens)
        is not distinct from (p_prompt, p_completion, p_total, p_total) then
      return 'already_settled';
    end if;
    raise exception 'Conflicting settlement';
  end if;
  if e.status <> r.status or e.status not in ('reserved', 'unknown') then
    raise exception 'Daily and wallet reservations do not match';
  end if;
  if p_total is not null and exists (
    select 1 from public.ai_groq_request_receipts
    where reservation_id = p_id and total_tokens is not null
      and (prompt_tokens, completion_tokens, total_tokens) is distinct from (p_prompt, p_completion, p_total)
  ) then raise exception 'Settlement conflicts with recorded Groq usage'; end if;

  if p_total is null then
    perform public.finish_ai_usage(p_id, null, null, null);
  else
    update public.ai_usage_events set prompt_tokens = p_prompt, completion_tokens = p_completion,
      total_tokens = p_total, status = 'completed', completed_at = now()
    where id = p_id;
  end if;
  return public.settle_wallet_usage(p_id, p_total);
end $$;

create or replace function public.settle_funded_groq_usage(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer,
  p_request_id text, p_completion_id text, p_http_status integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  maximum integer;
  known_receipt public.ai_groq_request_receipts%rowtype;
begin
  if p_http_status is null then
    return public.settle_funded_ai_usage(p_id, p_prompt, p_completion, p_total);
  end if;

  -- Serialize receipt creation with operator reconciliation before taking an
  -- implicit foreign key lock on the wallet reservation.
  perform 1 from public.ai_usage_events where id = p_id for update;
  if not found then raise exception 'Unknown funded reservation'; end if;
  select max_tokens into strict maximum from public.ai_wallet_reservations where id = p_id;

  insert into public.ai_groq_request_receipts(
    reservation_id, provider_request_id, completion_id, http_status, prompt_tokens, completion_tokens, total_tokens
  ) values (p_id, p_request_id, p_completion_id, p_http_status, p_prompt, p_completion, p_total)
  on conflict (reservation_id) do nothing;

  select * into strict known_receipt from public.ai_groq_request_receipts where reservation_id = p_id;
  if (known_receipt.provider_request_id, known_receipt.completion_id, known_receipt.http_status,
      known_receipt.prompt_tokens, known_receipt.completion_tokens, known_receipt.total_tokens)
    is distinct from (p_request_id, p_completion_id, p_http_status, p_prompt, p_completion, p_total)
  then raise exception 'Conflicting Groq receipt'; end if;

  if p_total > maximum then
    if public.settle_funded_ai_usage(p_id, null, null, null) = 'already_settled' then
      raise exception 'Conflicting settlement';
    end if;
    return 'review_required';
  end if;
  return public.settle_funded_ai_usage(p_id, p_prompt, p_completion, p_total);
end $$;

create function public.reconcile_funded_ai_usage(
  p_id uuid, p_brand text, p_prompt integer, p_completion integer, p_total integer,
  p_evidence text, p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  e public.ai_usage_events%rowtype;
  r public.ai_wallet_reservations%rowtype;
  existing public.ai_usage_reconciliations%rowtype;
  result text;
begin
  if p_prompt is null or p_completion is null or p_total is null or p_prompt < 0 or p_completion < 0
      or p_prompt::bigint + p_completion <> p_total
      or length(trim(coalesce(p_evidence, ''))) not between 8 and 256
      or length(trim(coalesce(p_operator, ''))) not between 2 and 128 then
    raise exception 'Verified reconciliation evidence required';
  end if;

  select * into e from public.ai_usage_events where id = p_id and brand_id = p_brand for update;
  if not found then raise exception 'Unknown funded reservation'; end if;
  select * into r from public.ai_wallet_reservations where id = p_id and brand_id = p_brand for update;
  if not found then raise exception 'Unknown funded reservation'; end if;

  if r.status = 'settled' then
    select * into existing from public.ai_usage_reconciliations where reservation_id = p_id and brand_id = p_brand;
    if found and (existing.prompt_tokens, existing.completion_tokens, existing.total_tokens, existing.evidence_reference)
        is not distinct from (p_prompt, p_completion, p_total, p_evidence) then
      return 'already_reconciled';
    end if;
    raise exception 'Conflicting usage reconciliation';
  end if;
  if r.status <> e.status or r.status not in ('reserved', 'unknown') then
    raise exception 'Daily and wallet reservations do not match';
  end if;
  if r.status = 'reserved' and greatest(r.created_at, e.created_at) > clock_timestamp() - interval '5 minutes' then
    raise exception 'Funded reservation is still in flight';
  end if;
  if p_total > r.max_tokens then raise exception 'Provider usage exceeds reservation'; end if;
  result := public.settle_funded_ai_usage(p_id, p_prompt, p_completion, p_total);
  insert into public.ai_usage_reconciliations(
    reservation_id, brand_id, prompt_tokens, completion_tokens, total_tokens, evidence_reference, operator_user_id
  ) values (p_id, p_brand, p_prompt, p_completion, p_total, p_evidence, p_operator);
  return result;
end $$;

-- Preserve unknown-outcome recovery runbooks while making the new stale path
-- require an explicit tenant ID.
create or replace function public.reconcile_unknown_funded_usage(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer, p_evidence text, p_operator text
) returns text language plpgsql security definer set search_path = '' as $$
declare
  brand text;
begin
  select brand_id into brand from public.ai_wallet_reservations where id = p_id and status in ('unknown', 'settled');
  if not found then raise exception 'Only unknown usage can be reconciled'; end if;
  return public.reconcile_funded_ai_usage(p_id, brand, p_prompt, p_completion, p_total, p_evidence, p_operator);
end $$;

revoke all on function public.reconcile_funded_ai_usage(uuid,text,integer,integer,integer,text,text)
  from public, anon, authenticated;
grant execute on function public.reconcile_funded_ai_usage(uuid,text,integer,integer,integer,text,text)
  to service_role;
