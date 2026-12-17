create schema billing_test_scheduler;
revoke all on schema billing_test_scheduler from public, anon, authenticated, service_role;

create table billing_test_scheduler.dispatches (
  request_id bigint primary key,
  route text not null check (route in ('/reconcile-billing', '/reconcile-wallet', '/billing-issues')),
  proof_digest bytea not null unique,
  queued_at timestamptz not null default now(),
  claimed_at timestamptz,
  responded_at timestamptz,
  http_status integer,
  timed_out boolean
);
alter table billing_test_scheduler.dispatches enable row level security;
revoke all on billing_test_scheduler.dispatches from public, anon, authenticated, service_role;

create function public.claim_billing_test_scheduler_dispatch(p_route text, p_proof text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_proof is null or p_proof !~ '^[a-f0-9]{64}$' then return false; end if;
  update billing_test_scheduler.dispatches
    set claimed_at = clock_timestamp()
    where route = p_route and proof_digest = extensions.digest(p_proof,'sha256')
      and claimed_at is null and queued_at > clock_timestamp() - interval '3 minutes';
  return found;
end $$;

revoke all on function public.claim_billing_test_scheduler_dispatch(text, text) from public, anon, authenticated;
grant execute on function public.claim_billing_test_scheduler_dispatch(text, text) to service_role;

-- The staging installer enables pg_net and invokes this as the Cron job owner.
-- Only a hash persists in the dispatch ledger. A queued proof is short-lived,
-- restricted to one endpoint, and consumed before the operation starts.
create function billing_test_scheduler.dispatch(p_route text)
returns bigint language plpgsql set search_path = '' as $$
declare
  destination constant text := 'https://teviq-support-ai-staging.onrender.com/internal';
  proof text := encode(extensions.gen_random_bytes(32),'hex');
  headers jsonb := jsonb_build_object('X-Teviq-Cron-Proof', proof, 'Content-Type', 'application/json');
  outbound bigint;
begin
  update billing_test_scheduler.dispatches d
    set responded_at = n.created, http_status = n.status_code, timed_out = coalesce(n.timed_out,false)
    from net._http_response n where d.request_id = n.id and d.responded_at is null;

  case p_route
    when '/reconcile-billing', '/reconcile-wallet' then
      outbound := net.http_post(destination || p_route, headers => headers, timeout_milliseconds => 120000);
    when '/billing-issues' then
      outbound := net.http_get(destination || p_route, headers => headers, timeout_milliseconds => 60000);
    else raise exception 'Unsupported billing scheduler route';
  end case;

  insert into billing_test_scheduler.dispatches(request_id, route, proof_digest)
    values (outbound, p_route, extensions.digest(proof,'sha256'));
  return outbound;
end $$;
revoke all on function billing_test_scheduler.dispatch(text) from public, anon, authenticated, service_role;
