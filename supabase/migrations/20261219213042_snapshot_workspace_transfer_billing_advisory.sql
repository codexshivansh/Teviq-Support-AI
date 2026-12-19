-- Read owner authority, open billing work and any mandate snapshot together.
-- The service compares a second observation after provider read-back.
create function public.workspace_transfer_billing_advisory(p_brand text, p_actor text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with observed as materialized (
    select public.workspace_transfer_billing_blockers(p_brand, p_actor) as blockers
  )
  select jsonb_build_object(
    'blockers', observed.blockers,
    'snapshot', case when cardinality(observed.blockers) = 0
      then public.workspace_transfer_billing_snapshot(p_brand, p_actor) end
  )
  from observed
  where observed.blockers is not null;
$$;

revoke all on function public.workspace_transfer_billing_advisory(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.workspace_transfer_billing_advisory(text, text) to service_role;
