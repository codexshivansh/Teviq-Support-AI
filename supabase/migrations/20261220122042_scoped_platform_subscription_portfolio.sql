-- Audit the exact grants used for one aggregate read in a single row.
create table public.platform_team_subscription_portfolio_audit (
  id uuid primary key default gen_random_uuid(),
  actor_user_id text not null references public.platform_team_members(user_id) on delete restrict,
  actor_role text not null check (actor_role in ('platform_owner','cofounder_admin')),
  scope_ids uuid[] not null,
  accessed_at timestamptz not null
);
alter table public.platform_team_subscription_portfolio_audit enable row level security;
revoke all on table public.platform_team_subscription_portfolio_audit from public, anon, authenticated, service_role;
create index platform_subscription_portfolio_audit_actor_time_idx
  on public.platform_team_subscription_portfolio_audit(actor_user_id, accessed_at desc);

create function public.read_platform_subscription_portfolio(p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  access_at timestamptz;
  observed_at timestamptz;
  earliest_expiry timestamptz;
  scope_ids uuid[];
  brand_ids text[];
  totals record;
begin
  select role into actor_role from public.platform_team_members
    where user_id=p_actor and status='active' and verified_at<=statement_timestamp()
      and role in ('platform_owner','cofounder_admin') for share;
  if not found then return null; end if;
  access_at := clock_timestamp();

  with eligible as materialized (
    select scope.id, scope.brand_id, scope.expires_at
    from public.platform_team_workspace_scopes scope
    join public.brands brand on brand.id=scope.brand_id and brand.is_active
    where scope.user_id=p_actor and scope.revoked_at is null
      and scope.granted_at<=access_at and scope.expires_at>access_at
      and (actor_role='platform_owner' or not exists (
        select 1 from public.platform_workspace_read_restrictions restriction
        where restriction.user_id=p_actor and restriction.brand_id=scope.brand_id
          and restriction.permission='subscription_finance'
      ))
    order by scope.brand_id,scope.id for share of scope,brand
  ), chosen as (
    select distinct on (brand_id) id,brand_id,expires_at from eligible
    order by brand_id,expires_at desc,id
  )
  select coalesce(array_agg(id order by brand_id),'{}'),coalesce(array_agg(brand_id order by brand_id),'{}'),min(expires_at)
  into scope_ids,brand_ids,earliest_expiry from chosen;
  observed_at := clock_timestamp();
  if earliest_expiry <= observed_at then return null; end if;

  with subscriptions as materialized (
    select subscription.* from public.billing_subscriptions subscription
    where subscription.brand_id=any(brand_ids) and subscription.currency='INR'
  ), paid as (
    select subscription.* from subscriptions subscription
    where subscription.paid_until>observed_at and exists (
      select 1 from public.billing_subscription_payments payment
      where payment.subscription_id=subscription.id and payment.period_end=subscription.paid_until
        and payment.period_start<=observed_at and payment.created_at<=observed_at
    )
  ), renewable as (
    select amount_paise from paid subscription
    where provider_subscription_id is not null and last_checked_at<=observed_at
      and (provider_status='active' or (provider_status='authenticated' and provider_start_at=paid_until))
      and cancel_requested_at is null and cancelled_at is null and not retry_required
      and not review_required and not renewal_charge_review_required and not subscription_refund_review_required
      and not exists (
        select from public.billing_paid_upgrade_intents upgrade
        where upgrade.subscription_id=subscription.id
          and (upgrade.proration_financial_review_at is not null or upgrade.proration_partial_review_at is not null)
      )
  ), postings as (
    select coalesce(sum(payment.amount_paise::numeric),0) as charges
    from subscriptions subscription
    join public.billing_subscription_payments payment on payment.subscription_id=subscription.id
    where payment.created_at>=observed_at-interval '720 hours' and payment.created_at<=observed_at
  ), refund_postings as (
    select coalesce(sum(refund.amount_paise::numeric),0) as refunds
    from subscriptions subscription
    join public.billing_subscription_payments payment on payment.subscription_id=subscription.id
    join public.billing_subscription_refund_events refund on refund.payment_id=payment.payment_id
    where refund.currency='INR' and refund.recorded_at>=observed_at-interval '720 hours' and refund.recorded_at<=observed_at
  )
  select (select count(*) from paid) as paid_workspaces,(select count(*) from renewable) as renewable_workspaces,
    (select coalesce(sum(amount_paise::numeric),0) from renewable) as mrr,
    postings.charges,refund_postings.refunds
  into totals from postings cross join refund_postings;

  if earliest_expiry <= clock_timestamp() then return null; end if;
  insert into public.platform_team_subscription_portfolio_audit(actor_user_id,actor_role,scope_ids,accessed_at)
    values (p_actor,actor_role,scope_ids,observed_at);
  return jsonb_build_object('currency','INR','asOf',observed_at,'scopeExpiresAt',earliest_expiry,
    'scopedWorkspaces',cardinality(brand_ids),'paidWorkspaces',totals.paid_workspaces,
    'renewableWorkspaces',totals.renewable_workspaces,'mrrPaise',totals.mrr::text,'arrPaise',(totals.mrr*12)::text,
    'chargesPaise',totals.charges::text,'refundsPaise',totals.refunds::text,'netPostedPaise',(totals.charges-totals.refunds)::text);
end;
$$;

revoke all on function public.read_platform_subscription_portfolio(text) from public, anon, authenticated, service_role;
grant execute on function public.read_platform_subscription_portfolio(text) to service_role;
