-- Published Groq on-demand prices, stored in exact trillionths of a USD
-- per token. These rates estimate provider cost and never post money.
create table public.groq_list_rate_versions (
  model text not null check (model ~ '^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$'),
  applies_from timestamptz not null,
  applies_until timestamptz not null,
  input_picousd integer not null check (input_picousd>=0),
  cached_input_picousd integer not null check (cached_input_picousd between 0 and input_picousd),
  output_picousd integer not null check (output_picousd>=0),
  source_url text not null check (source_url ~ '^https://console[.]groq[.]com/docs/model/[A-Za-z0-9_./-]+$'),
  primary key (model, applies_from),
  check (isfinite(applies_from) and isfinite(applies_until) and applies_until>applies_from),
  exclude using gist (model with =, tstzrange(applies_from,applies_until,'[)') with &&)
);
alter table public.groq_list_rate_versions enable row level security;
revoke all on table public.groq_list_rate_versions from public, anon, authenticated, service_role;

-- Use the rates only from the verified observation forward. End the
-- estimate window after 30 days unless another reviewed version follows.
insert into public.groq_list_rate_versions
  (model,applies_from,applies_until,input_picousd,cached_input_picousd,output_picousd,source_url)
values
  ('openai/gpt-oss-20b','2026-12-20T12:44:30Z','2027-01-19T12:44:30Z',170000,90000,360000,
    'https://console.groq.com/docs/model/openai/gpt-oss-20b'),
  ('openai/gpt-oss-120b','2026-12-20T12:44:30Z','2027-01-19T12:44:30Z',330000,170000,710000,
    'https://console.groq.com/docs/model/openai/gpt-oss-120b');

-- Only the locked Platform finance projection may call this reducer.
-- Price by reservation time so late settlement cannot change the rate used.
create function public.estimate_scoped_funded_groq_list_cost(p_brands text[],p_as_of timestamptz)
returns jsonb language sql stable set search_path = '' as $$
  with usage as (
    select receipt.total_tokens=0 and reservation.status='settled' and reservation.actual_tokens=0 as zero_usage,
      receipt.http_status=200 and receipt.total_tokens>0 and rate.model is not null as has_rate,
      receipt.completion_tokens::numeric*rate.output_picousd as output_cost,
      receipt.prompt_tokens,receipt.cached_prompt_tokens,rate.input_picousd,rate.cached_input_picousd
    from public.ai_wallet_reservations reservation
    left join public.ai_groq_request_receipts receipt on receipt.reservation_id=reservation.id
      and receipt.recorded_at<=p_as_of
    left join public.groq_list_rate_versions rate on rate.model=receipt.response_model
      and reservation.created_at>=rate.applies_from and reservation.created_at<rate.applies_until
    where reservation.brand_id=any(p_brands)
      and reservation.created_at>=p_as_of-interval '720 hours' and reservation.created_at<=p_as_of
  ), estimated as (
    select zero_usage,has_rate,
      output_cost + (prompt_tokens-coalesce(cached_prompt_tokens,prompt_tokens))::numeric*input_picousd
        + coalesce(cached_prompt_tokens,prompt_tokens)::numeric*cached_input_picousd as lower_cost,
      output_cost + (prompt_tokens-coalesce(cached_prompt_tokens,0))::numeric*input_picousd
        + coalesce(cached_prompt_tokens,0)::numeric*cached_input_picousd as upper_cost
    from usage
  )
  select jsonb_build_object('currency','USD','basis','groq_on_demand_list',
    'totalRequests',count(*),
    'zeroTokenRequests',count(*) filter (where zero_usage),
    'pricedRequests',count(*) filter (where has_rate),
    'rangedRequests',count(*) filter (where has_rate and lower_cost<upper_cost),
    'unpricedRequests',count(*) filter (where has_rate is not true and zero_usage is not true),
    'lowerPicoUsd',(sum(lower_cost) filter (where has_rate))::text,
    'upperPicoUsd',(sum(upper_cost) filter (where has_rate))::text
  ) from estimated;
$$;
revoke all on function public.estimate_scoped_funded_groq_list_cost(text[],timestamptz)
  from public, anon, authenticated, service_role;

create or replace function public.read_platform_subscription_portfolio(p_actor text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  access_at timestamptz;
  observed_at timestamptz;
  earliest_expiry timestamptz;
  scope_ids uuid[];
  brand_ids text[];
  totals record;
  cost_estimate jsonb;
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

  cost_estimate := public.estimate_scoped_funded_groq_list_cost(brand_ids,observed_at);
  if earliest_expiry <= clock_timestamp() then return null; end if;
  insert into public.platform_team_subscription_portfolio_audit(actor_user_id,actor_role,scope_ids,accessed_at)
    values (p_actor,actor_role,scope_ids,observed_at);
  return jsonb_build_object('currency','INR','asOf',observed_at,'scopeExpiresAt',earliest_expiry,
    'scopedWorkspaces',cardinality(brand_ids),'paidWorkspaces',totals.paid_workspaces,
    'renewableWorkspaces',totals.renewable_workspaces,'mrrPaise',totals.mrr::text,'arrPaise',(totals.mrr*12)::text,
    'chargesPaise',totals.charges::text,'refundsPaise',totals.refunds::text,'netPostedPaise',(totals.charges-totals.refunds)::text,
    'groqListCost',cost_estimate);
end;
$$;

revoke all on function public.read_platform_subscription_portfolio(text) from public, anon, authenticated, service_role;
grant execute on function public.read_platform_subscription_portfolio(text) to service_role;
