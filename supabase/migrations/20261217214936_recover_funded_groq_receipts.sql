alter table public.ai_groq_request_receipts
  add column next_settlement_attempt_at timestamptz,
  add column settlement_recovery_attempts smallint not null default 0
    check (settlement_recovery_attempts between 0 and 5);

create index ai_groq_request_receipts_settlement_queue_idx
  on public.ai_groq_request_receipts(next_settlement_attempt_at,reservation_id)
  where next_settlement_attempt_at is not null;

create function public.record_funded_groq_receipt(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer,
  p_request_id text, p_completion_id text, p_http_status integer
) returns integer language plpgsql set search_path = '' as $$
declare
  daily public.ai_usage_events%rowtype;
  maximum integer;
  known public.ai_groq_request_receipts%rowtype;
begin
  select * into strict daily from public.ai_usage_events where id=p_id for update;
  select max_tokens into strict maximum from public.ai_wallet_reservations
    where id=p_id and brand_id=daily.brand_id;
  if daily.status='completed' and p_total is not null and
    (daily.prompt_tokens,daily.completion_tokens,daily.total_tokens)
      is distinct from (p_prompt,p_completion,p_total) then
    raise exception 'Conflicting settlement';
  end if;

  insert into public.ai_groq_request_receipts
    (reservation_id,provider_request_id,completion_id,http_status,prompt_tokens,completion_tokens,total_tokens)
  values (p_id,p_request_id,p_completion_id,p_http_status,p_prompt,p_completion,p_total)
  on conflict (reservation_id) do nothing;
  select * into strict known from public.ai_groq_request_receipts where reservation_id=p_id;
  if (known.provider_request_id,known.completion_id,known.http_status,
      known.prompt_tokens,known.completion_tokens,known.total_tokens)
    is distinct from (p_request_id,p_completion_id,p_http_status,p_prompt,p_completion,p_total)
  then raise exception 'Conflicting Groq receipt'; end if;
  return maximum;
end $$;

-- Callers already hold the tenant's daily event lock, which is also the
-- first lock taken by the recovery worker and both settlement paths.
create function public.schedule_funded_groq_receipt_recovery(p_id uuid)
returns boolean language sql set search_path = '' as $$
  update public.ai_groq_request_receipts
    set next_settlement_attempt_at=coalesce(next_settlement_attempt_at,clock_timestamp()+interval '5 minutes')
    where reservation_id=p_id and settlement_recovery_attempts<5
    returning true;
$$;

create or replace function public.settle_funded_groq_usage(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer,
  p_request_id text, p_completion_id text, p_http_status integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  maximum integer;
  outcome text;
begin
  if p_http_status is null then
    return public.settle_funded_ai_usage(p_id,p_prompt,p_completion,p_total);
  end if;
  maximum := public.record_funded_groq_receipt(p_id,p_prompt,p_completion,p_total,
    p_request_id,p_completion_id,p_http_status);
  if p_total>maximum then
    if public.settle_funded_ai_usage(p_id,null,null,null)='already_settled' then
      raise exception 'Conflicting settlement';
    end if;
    return 'review_required';
  end if;

  begin
    outcome := public.settle_funded_ai_usage(p_id,p_prompt,p_completion,p_total);
  exception when others then
    -- The failed accounting transaction rolls back to this savepoint. Only
    -- an identifiable successful completion with verified usage may retry.
    if p_http_status=200 and p_completion_id is not null and p_total is not null then
      return case when public.schedule_funded_groq_receipt_recovery(p_id)
        then 'settlement_pending' else 'settlement_review_required' end;
    end if;
    raise;
  end;
  update public.ai_groq_request_receipts set next_settlement_attempt_at=null
    where reservation_id=p_id and next_settlement_attempt_at is not null;
  return outcome;
end $$;

-- The application uses this idempotent handoff if the settlement RPC response
-- was lost. A completed reservation stays closed and an overrun stays held.
create function public.queue_funded_groq_receipt(
  p_id uuid, p_prompt integer, p_completion integer, p_total integer,
  p_request_id text, p_completion_id text, p_http_status integer
) returns text language plpgsql security definer set search_path = '' as $$
declare
  maximum integer;
begin
  if p_http_status is distinct from 200 or p_completion_id is null
    or p_prompt is null or p_completion is null or p_total is null then
    raise exception 'Verified Groq completion required';
  end if;
  maximum := public.record_funded_groq_receipt(p_id,p_prompt,p_completion,p_total,
    p_request_id,p_completion_id,p_http_status);
  if p_total>maximum then return 'review_required'; end if;
  if exists(select 1 from public.ai_usage_events where id=p_id and status='completed') then
    return 'already_settled';
  end if;
  return case when public.schedule_funded_groq_receipt_recovery(p_id)
    then 'settlement_pending' else 'settlement_review_required' end;
end $$;

create function public.recover_funded_groq_receipts()
returns jsonb language plpgsql security definer set search_path = '' set lock_timeout = '3s' as $$
declare
  job record;
  receipt public.ai_groq_request_receipts%rowtype;
  checked integer := 0;
  recovered integer := 0;
  errors integer := 0;
  pending integer;
begin
  for job in
    select e.id, e.brand_id from public.ai_groq_request_receipts r
    join public.ai_usage_events e on e.id=r.reservation_id
    where r.next_settlement_attempt_at<=clock_timestamp()
    order by r.next_settlement_attempt_at,r.reservation_id
    limit 1 for update of e skip locked
  loop
    checked := checked+1;
    select * into strict receipt from public.ai_groq_request_receipts where reservation_id=job.id;
    if receipt.next_settlement_attempt_at is null
      or receipt.next_settlement_attempt_at>clock_timestamp() then continue; end if;
    if exists(select 1 from public.ai_usage_events where id=job.id and status='completed') then
      update public.ai_groq_request_receipts set next_settlement_attempt_at=null where reservation_id=job.id;
      continue;
    end if;
    begin
      if receipt.http_status<>200 or receipt.completion_id is null or receipt.total_tokens is null then
        raise exception 'Verified Groq completion required';
      end if;
      perform public.reconcile_funded_ai_usage(job.id,job.brand_id,receipt.prompt_tokens,
        receipt.completion_tokens,receipt.total_tokens,'groq-receipt:'||receipt.completion_id,'automated-groq-recovery');
      update public.ai_groq_request_receipts set next_settlement_attempt_at=null where reservation_id=job.id;
      recovered := recovered+1;
    exception when others then
      update public.ai_groq_request_receipts
        set settlement_recovery_attempts=settlement_recovery_attempts+1,
            next_settlement_attempt_at=case when settlement_recovery_attempts>=4 then null
              else clock_timestamp()+interval '5 minutes' * (settlement_recovery_attempts+1) end
        where reservation_id=job.id;
      errors := errors+1;
    end;
  end loop;
  select count(*) into pending from public.ai_groq_request_receipts where next_settlement_attempt_at is not null;
  return jsonb_build_object('checked',checked,'recovered',recovered,'pending',pending,'errors',errors);
end $$;

revoke all on function public.record_funded_groq_receipt(uuid,integer,integer,integer,text,text,integer),
  public.schedule_funded_groq_receipt_recovery(uuid), public.queue_funded_groq_receipt(uuid,integer,integer,integer,text,text,integer),
  public.recover_funded_groq_receipts() from public, anon, authenticated, service_role;
grant execute on function public.queue_funded_groq_receipt(uuid,integer,integer,integer,text,text,integer),
  public.recover_funded_groq_receipts() to service_role;
