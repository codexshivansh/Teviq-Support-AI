-- Rollout is opt-in at the database boundary. A cutoff preserves already
-- issued checkout attempts while requiring verified linkage for every new one.
create table teviq_billing_private.trial_business_verification_policy (
  singleton boolean primary key check (singleton),
  required_from timestamptz check (required_from is null or isfinite(required_from))
);
insert into teviq_billing_private.trial_business_verification_policy(singleton) values (true);
revoke all on teviq_billing_private.trial_business_verification_policy from public, anon, authenticated, service_role;

create function teviq_billing_private.trial_claim_is_closed(p_subscription uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.billing_subscriptions
    where id = p_subscription and provider_status in ('cancelled', 'expired')
      and cancelled_at is not null and review_required is false and access_started_at is null and paid_until is null
  )
$$;
revoke all on function teviq_billing_private.trial_claim_is_closed(uuid) from public, anon, authenticated, service_role;

create or replace function teviq_billing_private.enforce_verified_business_trial()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  business public.billing_verified_businesses%rowtype;
  starts_trial boolean;
  new_attempt boolean;
  cutoff timestamptz;
begin
  if tg_op = 'INSERT' then
    starts_trial := new.access_started_at is not null;
    new_attempt := true;
    perform 1 from public.brands where id = new.brand_id for update;
  else
    starts_trial := old.access_started_at is null and new.access_started_at is not null;
    new_attempt := new.attempt_no is distinct from old.attempt_no;
    if not starts_trial and not new_attempt then return new; end if;
  end if;

  select b.* into business from public.billing_verified_businesses b
    join public.billing_verified_business_workspaces w on w.business_id = b.id
    where w.brand_id = new.brand_id for update of b;
  if not found then
    select required_from into strict cutoff from teviq_billing_private.trial_business_verification_policy where singleton;
    if cutoff <= clock_timestamp() and (new_attempt or new.trial_started_at >= cutoff) then
      raise exception 'verified_business_trial_required';
    end if;
    return new;
  end if;

  if business.trial_consumed_at is not null then raise exception 'verified_business_trial_already_used'; end if;
  if business.trial_subscription_id is not null and business.trial_subscription_id is distinct from new.id
    and not teviq_billing_private.trial_claim_is_closed(business.trial_subscription_id)
    then raise exception 'verified_business_trial_checkout_pending'; end if;

  update public.billing_verified_businesses set trial_subscription_id = new.id,
    trial_consumed_at = case when starts_trial then new.access_started_at else null end where id = business.id;
  return new;
end $$;

-- The owner sees an eligibility state only. Business IDs and the other
-- workspace's checkout state, identity and payment history never leave SQL.
create function public.verified_business_trial_status(p_brand text, p_owner text)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
  subscription public.billing_subscriptions%rowtype;
  business public.billing_verified_businesses%rowtype;
  owner_id text;
  cutoff timestamptz;
begin
  select * into subscription from public.billing_subscriptions where brand_id = p_brand;
  select owner_user_id into owner_id from public.client_workspace_owners where brand_id = p_brand;
  owner_id := coalesce(owner_id, subscription.owner_user_id);
  select required_from into strict cutoff from teviq_billing_private.trial_business_verification_policy where singleton;
  if p_owner is null or owner_id is distinct from p_owner then
    -- Before rollout, an unclaimed legacy workspace with no billing or
    -- verification record still follows the existing brand-access flow.
    if p_owner is not null and owner_id is null and (cutoff is null or cutoff > now())
      and not exists (select 1 from public.billing_verified_business_workspaces where brand_id = p_brand)
      then return 'available'; end if;
    return 'unavailable';
  end if;

  select b.* into business from public.billing_verified_businesses b
    join public.billing_verified_business_workspaces w on w.business_id = b.id where w.brand_id = p_brand;
  if found then
    if business.trial_consumed_at is not null then return 'used'; end if;
    if business.trial_subscription_id is not null and business.trial_subscription_id is distinct from subscription.id
      and not teviq_billing_private.trial_claim_is_closed(business.trial_subscription_id) then return 'checkout_pending'; end if;
    return 'available';
  end if;

  if cutoff <= now() and (subscription.id is null or subscription.trial_started_at >= cutoff
    or subscription.retry_required or subscription.cancelled_at is not null) then return 'verification_required'; end if;
  return 'available';
end $$;

revoke all on function public.verified_business_trial_status(text,text) from public, anon, authenticated;
grant execute on function public.verified_business_trial_status(text,text) to service_role;
