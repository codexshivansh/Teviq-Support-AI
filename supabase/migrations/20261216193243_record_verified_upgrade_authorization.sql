-- Keep mandate authorization separate from any provider charge for an upgrade.
alter table public.billing_paid_upgrade_intents
  add column mandate_authorization_verified_at timestamptz,
  add constraint paid_upgrade_mandate_authorization_follows_binding check (
    mandate_authorization_verified_at is null or
      (provider_bound_at is not null and mandate_authorization_verified_at >= provider_bound_at)
  );

create function public.record_paid_upgrade_mandate_authorization(
  p_quote uuid, p_brand text, p_owner text, p_provider_subscription text,
  p_target_provider_plan text, p_provider_start timestamptz, p_provider_charge_at timestamptz,
  p_provider_expires timestamptz, p_provider_created timestamptz,
  p_provider_status text, p_paid_count integer
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
  observed_at timestamptz;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict intent from public.billing_paid_upgrade_intents
    where quote_id = q.id and subscription_id = s.id;

  if intent.provider_subscription_id is null or intent.provider_bound_at is null
     or intent.closed_unstarted_at is not null
     or p_provider_subscription is distinct from intent.provider_subscription_id
     or p_target_provider_plan is distinct from intent.target_provider_plan_id
     or p_provider_start is distinct from q.period_end or p_provider_charge_at is distinct from q.period_end
     or p_provider_expires is distinct from date_trunc('second',q.expires_at)
     or p_provider_created is distinct from intent.provider_created_at
     or p_provider_status is distinct from 'authenticated'
     or p_paid_count is distinct from 0 then
    raise exception 'paid_upgrade_authorization_evidence_mismatch';
  end if;
  observed_at := clock_timestamp();
  perform public.assert_current_paid_upgrade_quote(s, q, observed_at);
  if observed_at >= p_provider_expires then raise exception 'paid_upgrade_quote_stale'; end if;
  if intent.mandate_authorization_verified_at is not null then return intent; end if;

  update public.billing_paid_upgrade_intents set mandate_authorization_verified_at = observed_at
    where quote_id = q.id returning * into intent;
  return intent;
end $$;

revoke all on function public.record_paid_upgrade_mandate_authorization(
  uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,text,integer
) from public, anon, authenticated;
grant execute on function public.record_paid_upgrade_mandate_authorization(
  uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz,text,integer
) to service_role;
