-- Null preserves the distinction between unobserved usage and an observed zero.
alter table public.ai_groq_request_receipts
  add column response_model text,
  add column cached_prompt_tokens integer,
  add constraint groq_receipt_cost_evidence_check check (
    (response_model is null or response_model ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$')
    and (cached_prompt_tokens is null or (prompt_tokens is not null and cached_prompt_tokens between 0 and prompt_tokens))
    and ((response_model is null and cached_prompt_tokens is null)
      or (http_status=200 and completion_id is not null and total_tokens is not null))
  );

-- Both underlying operations hold the daily usage event lock until commit.
-- Receipt enrichment therefore serializes with settlement and queue recovery.
create function public.record_funded_groq_usage_with_cost_evidence(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer,
  p_request_id text, p_completion_id text, p_http_status integer,
  p_response_model text, p_cached_prompt_tokens integer, p_queue_recovery boolean
) returns text language plpgsql security definer set search_path = '' as $$
declare
  outcome text;
begin
  if p_queue_recovery is null or p_http_status is distinct from 200 or p_completion_id is null
    or p_prompt is null or p_completion is null or p_total is null
    or (p_response_model is null and p_cached_prompt_tokens is null)
    or (p_response_model is not null and p_response_model !~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$')
    or (p_cached_prompt_tokens is not null and p_cached_prompt_tokens not between 0 and p_prompt)
  then raise exception 'Invalid Groq cost evidence'; end if;

  if p_queue_recovery then
    outcome := public.queue_funded_groq_receipt(p_id,p_prompt,p_completion,p_total,
      p_request_id,p_completion_id,p_http_status);
  else
    outcome := public.settle_funded_groq_usage(p_id,p_prompt,p_completion,p_total,
      p_request_id,p_completion_id,p_http_status);
  end if;

  update public.ai_groq_request_receipts
  set response_model=coalesce(response_model,p_response_model),
      cached_prompt_tokens=coalesce(cached_prompt_tokens,p_cached_prompt_tokens)
  where reservation_id=p_id
    and (p_response_model is null or response_model is null or response_model=p_response_model)
    and (p_cached_prompt_tokens is null or cached_prompt_tokens is null or cached_prompt_tokens=p_cached_prompt_tokens);
  if not found then raise exception 'Conflicting Groq cost evidence'; end if;
  return outcome;
end;
$$;

revoke all on function public.record_funded_groq_usage_with_cost_evidence(uuid,integer,integer,integer,text,text,integer,text,integer,boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.record_funded_groq_usage_with_cost_evidence(uuid,integer,integer,integer,text,text,integer,text,integer,boolean)
  to service_role;
