-- Store only opaque provider identifiers and an HTTP status. Request text,
-- response text, credentials and unsolicited provider fields never enter SQL.
create table public.ai_groq_request_receipts (
  reservation_id uuid primary key references public.ai_wallet_reservations(id),
  provider_request_id text unique check (provider_request_id ~ '^(req|rq)_[A-Za-z0-9_-]{6,100}$'),
  completion_id text unique check (completion_id ~ '^chatcmpl-[A-Za-z0-9_-]{6,100}$'),
  http_status integer not null check (http_status between 200 and 599),
  prompt_tokens integer check (prompt_tokens >= 0),
  completion_tokens integer check (completion_tokens >= 0),
  total_tokens integer check (total_tokens >= 0),
  recorded_at timestamptz not null default now(),
  constraint groq_receipt_usage check (
    (prompt_tokens is null and completion_tokens is null and total_tokens is null)
    or (prompt_tokens is not null and completion_tokens is not null and total_tokens is not null
      and prompt_tokens::bigint + completion_tokens = total_tokens)
  )
);
alter table public.ai_groq_request_receipts enable row level security;
revoke all on public.ai_groq_request_receipts from public, anon, authenticated, service_role;
grant select on public.ai_groq_request_receipts to service_role;

create function public.settle_funded_groq_usage(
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

  select max_tokens into strict maximum from public.ai_wallet_reservations where id = p_id;
  -- The receipt serializes duplicate completions for a reservation. All
  -- monetary writes still go through the existing atomic settlement function.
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
    perform public.settle_funded_ai_usage(p_id, null, null, null);
    return 'review_required';
  end if;
  return public.settle_funded_ai_usage(p_id, p_prompt, p_completion, p_total);
end $$;

revoke all on function public.settle_funded_groq_usage(uuid,integer,integer,integer,text,text,integer)
  from public, anon, authenticated;
grant execute on function public.settle_funded_groq_usage(uuid,integer,integer,integer,text,text,integer)
  to service_role;
