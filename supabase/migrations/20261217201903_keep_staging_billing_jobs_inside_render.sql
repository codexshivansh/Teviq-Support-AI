drop function public.claim_billing_test_scheduler_dispatch(text,text);
alter table billing_test_scheduler.dispatches
  drop column proof_digest,
  add column lease_id uuid,
  add column lease_until timestamptz,
  add column finished_at timestamptz,
  add column result jsonb;

-- pg_net is only a wake-up signal. Requests in its queue are readable by
-- other database roles on the managed platform, so they contain no proof.
create or replace function billing_test_scheduler.dispatch(p_route text)
returns bigint language plpgsql set search_path = '' as $$
declare
  outbound bigint;
begin
  if p_route is null or p_route not in ('/reconcile-billing', '/reconcile-wallet', '/billing-issues') then
    raise exception 'Unsupported billing scheduler route';
  end if;

  update billing_test_scheduler.dispatches d
    set responded_at = n.created, http_status = n.status_code, timed_out = coalesce(n.timed_out,false)
    from net._http_response n where d.request_id = n.id and d.responded_at is null;

  outbound := net.http_get('https://teviq-support-ai-staging.onrender.com/health', timeout_milliseconds => 120000);
  insert into billing_test_scheduler.dispatches(request_id, route) values (outbound, p_route);
  return outbound;
end $$;

create function public.claim_billing_test_scheduled_job(p_lease uuid)
returns table(request_id text, route text) language sql security definer set search_path = '' as $$
  with candidate as (
    select d.request_id from billing_test_scheduler.dispatches d
    where p_lease is not null and d.finished_at is null and d.queued_at > now() - interval '45 minutes'
      and (d.lease_until is null or d.lease_until <= now())
    order by d.queued_at, d.request_id for update skip locked limit 1
  )
  update billing_test_scheduler.dispatches d
    set claimed_at = now(), lease_id = p_lease, lease_until = now() + interval '5 minutes'
    from candidate c where d.request_id = c.request_id
    returning d.request_id::text, d.route;
$$;

create function public.finish_billing_test_scheduled_job(p_request bigint, p_lease uuid, p_result jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_result is null or jsonb_typeof(p_result) <> 'object' then return false; end if;
  update billing_test_scheduler.dispatches
    set finished_at = now(), result = jsonb_strip_nulls(jsonb_build_object(
      'status', p_result->'status', 'httpStatus', p_result->'httpStatus',
      'checked', p_result->'checked', 'pending', p_result->'pending',
      'recovered', p_result->'recovered', 'errors', p_result->'errors',
      'scanned', p_result->'scanned', 'truncated', p_result->'truncated',
      'critical', p_result->'critical', 'warnings', p_result->'warnings'
    ))
    where request_id = p_request and lease_id = p_lease and lease_until > now() and finished_at is null;
  return found;
end $$;

revoke all on function public.claim_billing_test_scheduled_job(uuid),
  public.finish_billing_test_scheduled_job(bigint,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.claim_billing_test_scheduled_job(uuid),
  public.finish_billing_test_scheduled_job(bigint,uuid,jsonb) to service_role;
