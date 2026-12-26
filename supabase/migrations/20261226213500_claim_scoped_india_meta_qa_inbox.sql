-- Isolated QA worker: leave leases and pending work for other workspaces
-- untouched. Use the legacy claim lock so overlapping workers cannot own the
-- same event. The existing unscoped claim is unchanged.
create function public.claim_india_qa_channel_message(p_worker_id uuid)
returns setof public.channel_message_inbox
language plpgsql volatile security definer set search_path='' as $$
declare
  workspace constant text := 'teviq-billing-qa-7c1dd417ec11';
  scope jsonb;
  event_id bigint;
begin
  if p_worker_id is null then return; end if;
  perform pg_advisory_xact_lock(628041);
  scope := teviq_billing_private.read_regional_meta_runtime_scope(workspace);
  if scope->>'state' is distinct from 'enabled' or scope->>'currency' is distinct from 'INR'
  then return; end if;

  update public.channel_message_inbox
    set status='needs_review', error_code='interrupted_' || status, updated_at=now()
    where brand_id=workspace and channel in ('whatsapp','instagram')
      and status in ('processing','sending') and lease_until<now();

  select e.id into event_id from public.channel_message_inbox e
    where e.brand_id=workspace and e.channel in ('whatsapp','instagram')
      and (e.status='pending' or (e.status='ready' and e.lease_until<now()))
      and not exists (select 1 from public.channel_message_inbox older
        where older.brand_id=e.brand_id and older.channel=e.channel and older.account_id=e.account_id
          and older.customer_id=e.customer_id and older.id<e.id
          and older.status not in ('sent','resolved'))
    order by e.id limit 1 for update;
  if event_id is null then return; end if;
  return query update public.channel_message_inbox
    set status=case when reply is null then 'processing' else 'ready' end,
      worker_id=p_worker_id, lease_until=now()+interval '5 minutes', updated_at=now()
    where id=event_id returning *;
end;
$$;

revoke all on function public.claim_india_qa_channel_message(uuid) from public,anon,authenticated,service_role;
grant execute on function public.claim_india_qa_channel_message(uuid) to service_role;
