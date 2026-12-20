-- Both the operator and the scoped report resolve the same verified ledgers.
create view public.razorpay_test_settlement_local_entries
  (entry_type,ledger,entity_id,brand_id,currency,amount_minor,payment_id,order_id)
  with (security_invoker=true) as
  select 'payment','subscription',payment.payment_id,subscription.brand_id,subscription.currency,
    payment.amount_paise::bigint,payment.payment_id,null::text
  from public.billing_subscription_payments payment
  join public.billing_subscriptions subscription on subscription.id=payment.subscription_id
  union all
  select 'payment','subscription',legacy.provider_payment_id,legacy.brand_id,legacy.currency,
    legacy.amount_paise,legacy.provider_payment_id,legacy.provider_order_id
  from public.billing_orders legacy where legacy.status='activated'
  union all
  select 'payment','wallet',wallet.provider_payment_id,wallet.brand_id,wallet.currency,
    wallet.total_paise,wallet.provider_payment_id,wallet.provider_order_id
  from public.ai_wallet_recharges wallet where wallet.status='paid'
  union all
  select 'payment','wallet',reservation.provider_payment_id,reservation.brand_id,reservation.currency,
    reservation.total_paise,reservation.provider_payment_id,reservation.provider_order_id
  from public.ai_wallet_auto_topup_reservations reservation where reservation.completed_at is not null
  union all
  select 'payment','subscription',upgrade.proration_payment_id,subscription.brand_id,quote.currency,
    quote.total_paise,upgrade.proration_payment_id,upgrade.proration_order_id
  from public.billing_paid_upgrade_intents upgrade
  join public.billing_paid_upgrade_quotes quote on quote.id=upgrade.quote_id
  join public.billing_subscriptions subscription on subscription.id=upgrade.subscription_id
  where upgrade.proration_outcome='captured'
  union all
  select 'refund','subscription',refund.provider_refund_id,subscription.brand_id,refund.currency,
    refund.amount_paise,payment.payment_id,null::text
  from public.billing_subscription_refund_events refund
  join public.billing_subscription_payments payment on payment.payment_id=refund.payment_id
  join public.billing_subscriptions subscription on subscription.id=payment.subscription_id
  union all
  select 'refund','wallet',refund.provider_refund_id,wallet.brand_id,refund.currency,
    refund.amount_paise,refund.provider_payment_id,wallet.provider_order_id
  from public.ai_wallet_refund_events refund
  join public.ai_wallet_recharges wallet on wallet.id=refund.recharge_id and wallet.provider_payment_id=refund.provider_payment_id
  where wallet.status='paid'
  union all
  select 'refund','wallet',adjustment.provider_id,reservation.brand_id,adjustment.currency,
    adjustment.amount_paise,adjustment.provider_payment_id,reservation.provider_order_id
  from public.ai_wallet_auto_topup_adjustments adjustment
  join public.ai_wallet_auto_topup_reservations reservation on reservation.id=adjustment.reservation_id
    and reservation.provider_payment_id=adjustment.provider_payment_id
  where adjustment.kind='refund' and reservation.completed_at is not null
  union all
  select 'refund','subscription',refund.provider_refund_id,subscription.brand_id,refund.currency,
    refund.amount_paise,refund.provider_payment_id,refund.provider_order_id
  from public.billing_paid_upgrade_refunds refund
  join public.billing_paid_upgrade_intents upgrade on upgrade.quote_id=refund.quote_id
    and upgrade.proration_payment_id=refund.provider_payment_id and upgrade.proration_order_id=refund.provider_order_id
  join public.billing_subscriptions subscription on subscription.id=upgrade.subscription_id
  where upgrade.proration_outcome='captured';
revoke all on table public.razorpay_test_settlement_local_entries from public, anon, authenticated, service_role;

create index razorpay_test_settled_entry_identity_idx
  on public.razorpay_test_settled_entry_keys(entry_type,entity_id,report_day)
  include (report_id,source_key_fingerprint);
create index razorpay_test_settlement_report_window_idx
  on public.razorpay_test_settlement_reports(report_day,source_key_fingerprint,revision desc);

create function public.classify_razorpay_test_settlement_entries(p_entries jsonb)
returns table (
  entry_type text, entity_id text, ledger text, brand_id text, currency text, state text,
  credit_minor bigint, debit_minor bigint, fee_minor bigint, tax_minor bigint
)
language sql stable set search_path = '' as $$
  with lines as (
    select entry->>'entryType' as kind,entry->>'entityId' as entity_id,entry->>'paymentId' as payment_id,
      entry->>'orderId' as order_id,entry->>'currency' as currency,
      (entry->>'amountMinor')::bigint as amount_minor,
      (entry->>'creditMinor')::bigint as credit_minor,(entry->>'debitMinor')::bigint as debit_minor,
      (entry->>'feeMinor')::bigint as fee_minor,(entry->>'taxMinor')::bigint as tax_minor,
      (entry->>'settled')::boolean as settled,(entry->>'onHold')::boolean as on_hold,
      count(*) over (partition by entry->>'entryType',entry->>'entityId') as report_multiplicity
    from jsonb_array_elements(p_entries) as source(entry)
  ), classified as (
    select line.kind,line.entity_id,source.ledger,source.brand_id,line.currency,line.credit_minor,line.debit_minor,line.fee_minor,line.tax_minor,
      case
        when line.kind not in ('payment','refund') then 'unallocated'
        when line.on_hold or not line.settled then 'pending'
        when line.report_multiplicity<>1 or source.candidates>1 then 'review'
        when source.candidates=0 then 'unallocated'
        when source.exact_matches<>1 or line.amount_minor<=0 then 'review'
        when line.kind='payment' and (line.debit_minor<>0 or line.credit_minor>line.amount_minor) then 'review'
        when line.kind='refund' and (line.credit_minor<>0 or line.debit_minor<line.amount_minor) then 'review'
        else 'matched'
      end as state
    from lines line
    cross join lateral (
      select count(*) as candidates,min(candidate.brand_id) as brand_id,min(candidate.ledger) as ledger,
        count(*) filter (where candidate.currency=line.currency and candidate.amount_minor=line.amount_minor
          and case when line.kind='refund' then candidate.payment_id=line.payment_id
            else line.payment_id is null or line.payment_id=line.entity_id end
          and (candidate.order_id is null or line.order_id is null or candidate.order_id=line.order_id)) as exact_matches
      from public.razorpay_test_settlement_local_entries candidate
      where candidate.entry_type=line.kind and candidate.entity_id=line.entity_id
    ) source
  )
  select kind,entity_id,case when state='matched' then ledger end,case when state='matched' then brand_id end,
    currency,state,credit_minor,debit_minor,fee_minor,tax_minor
  from classified;
$$;

revoke all on function public.classify_razorpay_test_settlement_entries(jsonb)
  from public, anon, authenticated, service_role;

create or replace function public.match_razorpay_test_settlement_entries(p_entries jsonb)
returns table (
  brand_id text, currency text, state text, credit_minor bigint, debit_minor bigint, fee_minor bigint, tax_minor bigint
)
language sql stable set search_path = '' as $$
  select brand_id,currency,state,credit_minor,debit_minor,fee_minor,tax_minor
  from public.classify_razorpay_test_settlement_entries(p_entries);
$$;

-- Select within confirmed report-day evidence, independent from capture dates.
-- Don't expose unmatched merchant rows or credit movements from another scope.
create function public.read_scoped_razorpay_test_settlements(p_brands text[],p_as_of timestamptz,p_include_wallet boolean)
returns jsonb language sql stable set search_path = '' as $$
  with bounds as (
    select (p_as_of at time zone 'Asia/Kolkata')::date as today
  ), current_reports as materialized (
    select distinct on (report.report_day,report.source_key_fingerprint)
      report.id,report.report_day,report.source_key_fingerprint,report.needs_review
    from public.razorpay_test_settlement_reports report cross join bounds
    where cardinality(p_brands)>0
      and report.report_day>=bounds.today-30 and report.report_day<bounds.today and report.observed_at<=p_as_of
    order by report.report_day,report.source_key_fingerprint,report.revision desc
  ), visible_identities as materialized (
    select distinct current.id,current.report_day,current.source_key_fingerprint,key.entry_type,key.entity_id
    from current_reports current
    join public.razorpay_test_settled_entry_keys key on key.report_id=current.id
    join public.razorpay_test_settlement_local_entries local
      on local.entry_type=key.entry_type and local.entity_id=key.entity_id
    where not current.needs_review and local.brand_id=any(p_brands)
      and (local.ledger='subscription' or p_include_wallet)
  ), unique_identities as materialized (
    select visible.* from visible_identities visible
    where not exists (
      select from public.razorpay_test_settled_entry_keys duplicate
      join public.razorpay_test_settlement_reports observation on observation.id=duplicate.report_id
      where duplicate.entry_type=visible.entry_type and duplicate.entity_id=visible.entity_id
        and (duplicate.report_day<>visible.report_day or duplicate.source_key_fingerprint<>visible.source_key_fingerprint)
        and observation.observed_at<=p_as_of
    )
  ), selected_entries as (
    select report.id,jsonb_agg(source.entry) as entries
    from (select distinct id from unique_identities) selected
    join public.razorpay_test_settlement_reports report on report.id=selected.id
    cross join lateral jsonb_array_elements(report.entries) source(entry)
    join unique_identities identity on identity.id=report.id
      and identity.entry_type=source.entry->>'entryType' and identity.entity_id=source.entry->>'entityId'
    group by report.id
  ), currency_totals as (
    select match.ledger,match.currency,count(*) as matched,
      sum(match.credit_minor)::text as credits,sum(match.debit_minor)::text as debits,
      sum(match.fee_minor)::text as fees,sum(match.tax_minor)::text as taxes
    from selected_entries selected
    cross join lateral public.classify_razorpay_test_settlement_entries(selected.entries) match
    where match.state='matched' and match.brand_id=any(p_brands)
      and (match.ledger='subscription' or p_include_wallet)
    group by match.ledger,match.currency
  ), results as (
    select ledger,jsonb_agg(jsonb_build_object('currency',currency,'matchedEntries',matched,
      'creditMinor',credits,'debitMinor',debits,'feeMinor',fees,'taxMinor',taxes) order by currency) totals
    from currency_totals group by ledger
  )
  select jsonb_build_object('mode','test','from',to_char(bounds.today-30,'YYYY-MM-DD'),
    'through',to_char(bounds.today-1,'YYYY-MM-DD'),
    'subscriptions',coalesce((select totals from results where ledger='subscription'),'[]'::jsonb),
    'prepaidWallet',coalesce((select totals from results where ledger='wallet'),'[]'::jsonb))
  from bounds;
$$;
revoke all on function public.read_scoped_razorpay_test_settlements(text[],timestamptz,boolean)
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
  settlement_report jsonb;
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
  settlement_report := public.read_scoped_razorpay_test_settlements(brand_ids,observed_at,actor_role='platform_owner');
  if earliest_expiry <= clock_timestamp() then return null; end if;
  insert into public.platform_team_subscription_portfolio_audit(actor_user_id,actor_role,scope_ids,accessed_at)
    values (p_actor,actor_role,scope_ids,observed_at);
  return jsonb_build_object('currency','INR','asOf',observed_at,'scopeExpiresAt',earliest_expiry,
    'scopedWorkspaces',cardinality(brand_ids),'paidWorkspaces',totals.paid_workspaces,
    'renewableWorkspaces',totals.renewable_workspaces,'mrrPaise',totals.mrr::text,'arrPaise',(totals.mrr*12)::text,
    'chargesPaise',totals.charges::text,'refundsPaise',totals.refunds::text,'netPostedPaise',(totals.charges-totals.refunds)::text,
    'groqListCost',cost_estimate,'razorpaySettlement',settlement_report);
end;
$$;

revoke all on function public.read_platform_subscription_portfolio(text) from public, anon, authenticated, service_role;
grant execute on function public.read_platform_subscription_portfolio(text) to service_role;
