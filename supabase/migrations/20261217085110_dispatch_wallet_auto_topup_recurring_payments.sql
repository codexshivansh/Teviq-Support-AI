alter table public.ai_wallet_auto_topup_reservations
  add column pre_dispatch_release_reason text,
  add constraint auto_topup_pre_dispatch_release_evidence check (
    pre_dispatch_release_reason is null or (released_at is not null and pre_dispatch_release_reason in (
      'cycle_ended', 'notice_expired', 'authorization_required', 'contact_unavailable',
      'threshold_not_reached', 'spending_cap_reached'))
  );

create index ai_wallet_auto_topup_pre_dispatch_releases
  on public.ai_wallet_auto_topup_reservations(consent_id, cycle_id, released_at desc)
  where pre_dispatch_release_reason is not null;

-- All paths share the subscription lock with renewal, consent disable and debit claim.
-- A released row has never authorized an outbound debit.
create function public.release_wallet_auto_topup_before_dispatch(p_id uuid, p_brand text, p_reason text)
returns text language plpgsql security definer set search_path = '' as $$
declare released text;
begin
  if p_reason is null or p_reason not in (
    'cycle_ended','notice_expired','authorization_required','contact_unavailable',
    'threshold_not_reached','spending_cap_reached') then raise exception 'invalid_wallet_auto_topup_release_reason'; end if;
  released := public.release_unsubmitted_wallet_auto_topup_budget(p_id,p_brand);
  if released = 'released' then
    update public.ai_wallet_auto_topup_reservations set pre_dispatch_release_reason = p_reason
      where id = p_id and brand_id = p_brand;
  end if;
  return released;
end $$;

-- Stage only calls this for the configured test workspace. Existing manual
-- checkout and the original atomic consent, balance and cap checks still apply.
create function public.prepare_wallet_auto_topup_tick(p_brand text, p_new_id uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  r public.ai_wallet_auto_topup_reservations%rowtype;
  chosen_consent uuid;
  paid_cycle uuid;
  action_at timestamptz;
begin
  select * into s from public.billing_subscriptions where brand_id = p_brand for update;
  if not found then return null; end if;
  action_at := clock_timestamp();
  select u.id into paid_cycle from public.ai_usage_cycles u
    join public.billing_subscription_payments p on p.payment_id = u.source_payment_id
      and p.subscription_id = s.id and p.period_start = u.period_start and p.period_end = u.period_end
    where u.subscription_id = s.id and u.brand_id = p_brand and u.cycle_kind = 'paid'
      and u.period_start <= action_at and u.period_end = s.paid_until and u.period_end > action_at;
  select c.id into chosen_consent from public.ai_wallet_auto_topup_consents c
    join public.ai_wallet_auto_topup_registrations auth on auth.consent_id = c.id
      and auth.provider_customer_id = c.provider_customer_id and auth.bound_at is not null
    where c.brand_id = p_brand and c.subscription_id = s.id and c.owner_user_id = s.owner_user_id
      and c.currency = s.currency and c.verified_at is not null and c.disabled_at is null and c.provider_expires_at > action_at;

  select * into r from public.ai_wallet_auto_topup_reservations
    where brand_id = p_brand and released_at is null and completed_at is null for update;
  if found then
    if r.dispatch_claimed_at is not null then return null; end if;
    if r.cycle_id is distinct from paid_cycle then
      perform public.release_wallet_auto_topup_before_dispatch(r.id,p_brand,'cycle_ended');
      return null;
    end if;
    if r.consent_id is distinct from chosen_consent then
      perform public.release_wallet_auto_topup_before_dispatch(r.id,p_brand,'authorization_required');
      return null;
    end if;
    -- A never-submitted debit cannot later capture. Bound notice orders have
    -- no autonomous provider debit. Stop sending notices on repeated failure.
    if r.notice_payment_after is not null
      and r.notice_payment_after + 86400 <= extract(epoch from action_at) then
      perform public.release_wallet_auto_topup_before_dispatch(r.id,p_brand,'notice_expired');
      return null;
    end if;
    return r.id;
  end if;

  if paid_cycle is null or chosen_consent is null or s.paid_until <= action_at + interval '25 hours'
    or s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
    or public.wallet_auto_topup_review_open(p_brand)
    or exists (select 1 from public.ai_wallet_auto_topup_reservations
      where consent_id = chosen_consent and cycle_id = paid_cycle
        and (pre_dispatch_release_reason = 'notice_expired'
          or (pre_dispatch_release_reason in ('authorization_required','contact_unavailable')
            and released_at > action_at - interval '30 minutes'))) then return null; end if;

  if public.reserve_wallet_auto_topup_budget(p_new_id,p_brand,chosen_consent) in ('reserved','already_reserved') then
    return p_new_id;
  end if;
  return null;
end $$;

-- Only this provider-aware wrapper is executable by the service role.
-- Guard the exact observed delivery and a short runway before paid access or
-- mandate expiry. Preserve the original claim as the atomic lifecycle check.
create function public.claim_wallet_auto_topup_recurring_payment(
  p_id uuid, p_brand text, p_order text, p_customer text, p_token text, p_notice text, p_delivered bigint
) returns text language plpgsql security definer set search_path = '' as $$
declare
  s public.billing_subscriptions%rowtype;
  r public.ai_wallet_auto_topup_reservations%rowtype;
  runway timestamptz;
begin
  select * into strict s from public.billing_subscriptions where brand_id = p_brand for update;
  select * into strict r from public.ai_wallet_auto_topup_reservations
    where id = p_id and brand_id = p_brand for update;
  if r.released_at is not null or r.completed_at is not null then return 'closed'; end if;
  if r.dispatch_claimed_at is not null then return 'reconciliation_required'; end if;
  if p_notice is null or p_delivered is null or r.provider_notice_id is distinct from p_notice
    or r.notice_delivered_at is distinct from p_delivered then return 'notice_required'; end if;
  runway := clock_timestamp() + interval '30 seconds';
  if s.paid_until is null or s.paid_until <= runway then return 'paid_cycle_required'; end if;
  if extract(epoch from runway) >= r.notice_payment_after + 86400 then return 'notice_expired'; end if;
  if not exists (
    select 1 from public.ai_wallet_auto_topup_consents c
      join public.ai_wallet_auto_topup_registrations auth on auth.consent_id = c.id
      and auth.provider_customer_id = c.provider_customer_id and auth.bound_at is not null
    where c.id = r.consent_id and c.brand_id = p_brand and c.subscription_id = s.id
      and c.provider_customer_id = p_customer and c.provider_token_id = p_token and c.provider_expires_at > runway
  ) then return 'authorization_required'; end if;
  return public.claim_wallet_auto_topup_dispatch(p_id,p_brand,p_order,p_customer,p_token);
end $$;

revoke execute on function public.claim_wallet_auto_topup_dispatch(uuid,text,text,text,text) from service_role;
revoke all on function public.release_wallet_auto_topup_before_dispatch(uuid,text,text),
  public.prepare_wallet_auto_topup_tick(text,uuid),
  public.claim_wallet_auto_topup_recurring_payment(uuid,text,text,text,text,text,bigint)
  from public, anon, authenticated;
grant execute on function public.release_wallet_auto_topup_before_dispatch(uuid,text,text),
  public.prepare_wallet_auto_topup_tick(text,uuid),
  public.claim_wallet_auto_topup_recurring_payment(uuid,text,text,text,text,text,bigint) to service_role;
