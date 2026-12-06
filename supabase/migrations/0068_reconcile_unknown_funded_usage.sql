-- Unknown provider outcomes keep both reservations held until an operator
-- verifies actual billable usage or verified non-billable failure.
create table public.ai_usage_reconciliations (
 reservation_id uuid primary key references public.ai_wallet_reservations(id),
 brand_id text not null references public.brands(id),
 prompt_tokens integer not null check(prompt_tokens>=0),
 completion_tokens integer not null check(completion_tokens>=0),
 total_tokens integer not null check(total_tokens>=0),
 evidence_reference text not null check(length(evidence_reference) between 8 and 256),
 operator_user_id text not null check(length(operator_user_id) between 2 and 128),
 resolved_at timestamptz not null default now(),
 check(prompt_tokens+completion_tokens=total_tokens)
);
alter table public.ai_usage_reconciliations enable row level security;
revoke all on public.ai_usage_reconciliations from public,anon,authenticated;
grant select on public.ai_usage_reconciliations to service_role;

create function public.reconcile_unknown_funded_usage(p_id uuid,p_prompt integer,
 p_completion integer,p_total integer,p_evidence text,p_operator text)
returns text language plpgsql security definer set search_path=public as $$
declare r public.ai_wallet_reservations%rowtype;
 existing public.ai_usage_reconciliations%rowtype;
 result text;
begin
 if p_prompt is null or p_completion is null or p_total is null
  or p_prompt<0 or p_completion<0 or p_prompt+p_completion<>p_total
  or length(coalesce(p_evidence,'')) not between 8 and 256
  or length(coalesce(p_operator,'')) not between 2 and 128 then
  raise exception 'Verified reconciliation evidence required';
 end if;
 select * into r from public.ai_wallet_reservations where id=p_id for update;
 if not found then raise exception 'Unknown funded reservation'; end if;
 if r.status='settled' then
  select * into existing from public.ai_usage_reconciliations where reservation_id=p_id;
  if found and existing.prompt_tokens=p_prompt and existing.completion_tokens=p_completion
   and existing.total_tokens=p_total and existing.evidence_reference=p_evidence then
   return 'already_reconciled';
  end if;
  raise exception 'Conflicting usage reconciliation';
 end if;
 if r.status<>'unknown' or not exists(select 1 from public.ai_usage_events
   where id=p_id and brand_id=r.brand_id and status='unknown') then
  raise exception 'Only unknown usage can be reconciled';
 end if;
 if p_total>r.max_tokens then raise exception 'Provider usage exceeds reservation'; end if;
 update public.ai_usage_events set prompt_tokens=p_prompt,completion_tokens=p_completion,
  total_tokens=p_total,status='completed',completed_at=now()
 where id=p_id and brand_id=r.brand_id and status='unknown';
 result:=public.settle_wallet_usage(p_id,p_total);
 insert into public.ai_usage_reconciliations(reservation_id,brand_id,prompt_tokens,
  completion_tokens,total_tokens,evidence_reference,operator_user_id)
 values(p_id,r.brand_id,p_prompt,p_completion,p_total,p_evidence,p_operator);
 return result;
end $$;
revoke all on function public.reconcile_unknown_funded_usage(uuid,integer,integer,integer,text,text)
 from public,anon,authenticated;
grant execute on function public.reconcile_unknown_funded_usage(uuid,integer,integer,integer,text,text)
 to service_role;
