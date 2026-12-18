alter function public.erase_customer_support_records(text, text, boolean)
  rename to erase_customer_support_records_before_manual_replies;
revoke all on function public.erase_customer_support_records_before_manual_replies(text, text, boolean)
  from public, anon, authenticated, service_role;

create function public.erase_customer_support_records(
  p_brand_id text, p_customer_id text, p_maintenance_confirmed boolean
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  counts jsonb;
  removed bigint;
begin
  if p_maintenance_confirmed is distinct from true
     or coalesce(length(btrim(p_brand_id)), 0) = 0
     or coalesce(length(btrim(p_customer_id)), 0) = 0 then
    raise exception 'verified scope and maintenance required';
  end if;

  perform pg_advisory_xact_lock(628041);
  perform 1 from public.brands where id = p_brand_id for update;
  perform 1 from public.workspace_manual_reply_reservations
    where brand_id = p_brand_id and customer_id = p_customer_id for update;
  if exists (
    select 1 from public.workspace_manual_reply_reservations
    where brand_id = p_brand_id and customer_id = p_customer_id and state = 'dispatching'
  ) then
    raise exception 'reconcile active manual reply dispatch before erasure';
  end if;

  counts := public.erase_customer_support_records_before_manual_replies(
    p_brand_id, p_customer_id, p_maintenance_confirmed
  );
  delete from public.workspace_manual_reply_reservations
    where brand_id = p_brand_id and customer_id = p_customer_id;
  get diagnostics removed = row_count;
  return counts || jsonb_build_object('workspace_manual_reply_reservations', removed);
end;
$$;
revoke all on function public.erase_customer_support_records(text, text, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.erase_customer_support_records(text, text, boolean) to service_role;
