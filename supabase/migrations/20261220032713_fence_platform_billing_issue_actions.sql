-- Provider inspection may take longer than a Platform Owner assignment.
-- Lock the current assignment and mandate through the audit insert.
create function public.record_billing_issue_action_as_platform_owner(
  p_subscription uuid, p_expected_provider text, p_reason text,
  p_action text, p_operator text, p_provider_evidence jsonb
) returns public.billing_issue_actions
language plpgsql security definer set search_path = '' as $$
declare
  entry public.billing_issue_actions;
begin
  if not public.lock_platform_owner_for_wallet_refund(p_operator) then
    raise insufficient_privilege using message = 'platform_owner_required';
  end if;

  perform 1 from public.billing_subscriptions
  where id = p_subscription and provider_subscription_id is not distinct from p_expected_provider
  for share;
  if not found then raise exception 'billing_issue_changed'; end if;

  insert into public.billing_issue_actions(
    subscription_id, reason, action, operator_user_id, provider_evidence
  ) values (p_subscription, p_reason, p_action, p_operator, p_provider_evidence)
  returning * into entry;
  return entry;
end;
$$;

revoke all on function public.record_billing_issue_action_as_platform_owner(uuid,text,text,text,text,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.record_billing_issue_action_as_platform_owner(uuid,text,text,text,text,jsonb)
  to service_role;
