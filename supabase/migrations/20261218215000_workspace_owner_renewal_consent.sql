alter table public.billing_mandate_replacements add column consenting_user_id text
  check (btrim(consenting_user_id) <> '');

create function public.create_workspace_owner_renewal_intent(
  p_brand text, p_actor text, p_id uuid, p_replacement uuid, p_consent text,
  p_provider text, p_status text, p_paid_until timestamptz, p_cancel_requested_at timestamptz,
  p_cancelled_at timestamptz, p_plan jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  billing_actor text;
begin
  select owner_user_id into billing_actor from public.billing_subscriptions
    where id=p_id and brand_id=p_brand for update;
  if not found then raise exception 'renewal_not_ready'; end if;

  perform 1 from public.brands where id=p_brand and is_active for update;
  if not found or public.workspace_team_role(p_actor,p_brand) is distinct from 'owner' then
    raise exception 'renewal_not_ready';
  end if;

  if p_consent in ('scheduled-downgrade-autopay-v1','active-downgrade-replace-autopay-v1') then
    perform public.create_scheduled_subscription_downgrade(
      p_id,p_replacement,billing_actor,p_consent,p_provider,p_status,p_paid_until,
      p_cancel_requested_at,p_cancelled_at,p_plan
    );
  elsif p_consent='expired-paid-reactivation-autopay-v1' then
    if p_plan is null then
      perform public.create_expired_subscription_reactivation(
        p_id,p_replacement,p_provider,p_status,p_paid_until,p_cancel_requested_at,p_cancelled_at,p_consent
      );
    else
      perform public.create_expired_reactivation_with_plan(
        p_id,p_replacement,p_provider,p_status,p_paid_until,p_cancel_requested_at,p_cancelled_at,p_consent,p_plan
      );
    end if;
  elsif p_consent='renewal-autopay-2026-11-21-v1' and p_plan is null then
    perform public.create_verified_renewal_mandate_intent(
      p_id,p_replacement,p_consent,p_provider,p_status,p_paid_until,p_cancel_requested_at,p_cancelled_at
    );
  else
    raise exception 'renewal_consent_required';
  end if;

  update public.billing_mandate_replacements set consenting_user_id=p_actor
    where id=p_replacement and subscription_id=p_id;
end;
$$;

revoke all on function public.create_workspace_owner_renewal_intent(text,text,uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.create_workspace_owner_renewal_intent(text,text,uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz,jsonb)
  to service_role;
