alter table public.billing_subscription_attempt_archive
  add column provider_plan_id text,
  add column amount_paise integer;

create function public.restart_subscription_with_plan(p_id uuid,p_provider text,p_consent text,p_plan jsonb)
returns void language plpgsql security invoker set search_path=public as $$
declare previous public.billing_subscriptions%rowtype;
begin
  select * into strict previous from public.billing_subscriptions where id=p_id for update;
  perform public.restart_subscription_setup(p_id,p_provider,p_consent);
  update public.billing_subscription_attempt_archive
    set provider_plan_id=previous.provider_plan_id, amount_paise=previous.amount_paise
    where subscription_id=p_id and provider_plan_id is null;
  update public.billing_subscriptions set plan_version=p_plan->>'id',
    provider_plan_id=p_plan->>'provider_plan_id', amount_paise=(p_plan->>'amount_paise')::integer,
    currency=p_plan->>'currency', features=p_plan->'features',
    max_calls_per_day=(p_plan->>'max_calls_per_day')::integer,
    max_tokens_per_day=(p_plan->>'max_tokens_per_day')::integer
    where id=p_id;
end $$;
revoke all on function public.restart_subscription_with_plan(uuid,text,text,jsonb) from public,anon,authenticated;
grant execute on function public.restart_subscription_with_plan(uuid,text,text,jsonb) to service_role;
grant update(provider_plan_id,amount_paise) on public.billing_subscription_attempt_archive to service_role;
