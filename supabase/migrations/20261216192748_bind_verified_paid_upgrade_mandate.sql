-- Bind the authorized test adapter's verified provider read-back to its
-- durable claim. Mere creation is not authorization, capture, or activation.
alter table public.billing_paid_upgrade_intents
  add column provider_subscription_id text unique,
  add column provider_created_at timestamptz,
  add column provider_bound_at timestamptz,
  add constraint paid_upgrade_mandate_binding_complete check (
    (provider_subscription_id is null and provider_created_at is null and provider_bound_at is null)
    or (provider_subscription_id is not null and provider_subscription_id ~ '^sub_[A-Za-z0-9]+$'
        and provider_created_at is not null and provider_bound_at is not null
        and provider_create_claimed_at is not null and closed_unstarted_at is null)
  );

create function public.bind_paid_upgrade_mandate(
  p_quote uuid, p_brand text, p_owner text, p_provider_subscription text,
  p_target_provider_plan text, p_provider_start timestamptz, p_provider_expires timestamptz,
  p_provider_created timestamptz, p_quantity integer, p_paid_count integer,
  p_provider_status text
) returns public.billing_paid_upgrade_intents
language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  q public.billing_paid_upgrade_quotes%rowtype;
  intent public.billing_paid_upgrade_intents%rowtype;
begin
  select * into strict s from public.billing_subscriptions
    where brand_id = p_brand and owner_user_id = p_owner for update;
  select * into strict q from public.billing_paid_upgrade_quotes
    where id = p_quote and subscription_id = s.id and owner_user_id = p_owner;
  select * into strict intent from public.billing_paid_upgrade_intents
    where quote_id = q.id and subscription_id = s.id;
  if intent.provider_create_claimed_at is null or intent.closed_unstarted_at is not null
     or coalesce(p_provider_subscription, '') !~ '^sub_[A-Za-z0-9]+$'
     or p_provider_subscription = q.provider_subscription_id
     or p_target_provider_plan is distinct from intent.target_provider_plan_id
     or p_provider_start is distinct from q.period_end
     or p_provider_expires is distinct from date_trunc('second', q.expires_at)
     or p_provider_created is null or p_provider_created <> date_trunc('second', p_provider_created)
     or p_provider_created < date_trunc('second', intent.provider_create_claimed_at)
     or p_provider_created >= p_provider_expires
     or p_provider_created > clock_timestamp()
     or p_quantity is distinct from 1 or p_paid_count is distinct from 0
     or coalesce(p_provider_status, '') not in ('created', 'expired', 'cancelled')
     or exists (select 1 from public.billing_subscriptions where provider_subscription_id = p_provider_subscription)
     or exists (select 1 from public.billing_mandate_replacements where provider_subscription_id = p_provider_subscription) then
    raise exception 'paid_upgrade_mandate_evidence_mismatch';
  end if;
  if intent.provider_subscription_id is not null then
    if intent.provider_subscription_id is distinct from p_provider_subscription
      or intent.provider_created_at is distinct from p_provider_created then
      raise exception 'paid_upgrade_mandate_conflict';
    end if;
    return intent;
  end if;
  update public.billing_paid_upgrade_intents
    set provider_subscription_id = p_provider_subscription,
        provider_created_at = p_provider_created,
        provider_bound_at = clock_timestamp()
    where quote_id = q.id returning * into intent;
  return intent;
end $$;

revoke all on function public.bind_paid_upgrade_mandate(
  uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,integer,integer,text
) from public, anon, authenticated;
grant execute on function public.bind_paid_upgrade_mandate(
  uuid,text,text,text,text,timestamptz,timestamptz,timestamptz,integer,integer,text
) to service_role;
