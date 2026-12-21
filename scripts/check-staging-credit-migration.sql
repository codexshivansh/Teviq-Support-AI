-- Inventory for migration review. No authority, payment or ledger changes are made.
begin isolation level repeatable read read only;
set local statement_timeout = '12s';
set local teviq.credit_migration_workspace_details = 'off';

with legacy_contracts as (
  select plan_version, currency, amount_paise, count(*) as subscriptions,
    count(*) filter (where paid_until > transaction_timestamp()) as paid_coverage,
    count(*) filter (where provider_status not in ('cancelled', 'completed', 'expired')) as nonterminal_subscriptions
  from public.billing_subscriptions
  where plan_version <> 'credit-subscription-inr-v1'
  group by plan_version, currency, amount_paise
), legacy_orders as (
  select plan_version,currency,amount_paise,
    count(*) filter (where status='pending') as pending_orders,
    count(*) filter (where status='activated') as activated_orders,
    count(*) filter (where status='cancelled') as cancelled_orders
  from public.billing_orders
  group by plan_version,currency,amount_paise
), wallet_postings as (
  select brand_id, sum(amount_subpaise) as posted_subpaise
  from public.ai_credit_ledger group by brand_id
), wallet_exposure as (
  select coalesce(a.brand_id,p.brand_id) as brand_id, a.available_subpaise, a.reserved_subpaise,
    coalesce(p.posted_subpaise,0) as posted_subpaise,
    a.brand_id is null or coalesce(p.posted_subpaise,0) <>
      a.available_subpaise::numeric + a.reserved_subpaise as ledger_mismatch
  from public.ai_credit_accounts a full join wallet_postings p using (brand_id)
), balances as (
  select count(*) filter (where available_subpaise > 0) as available_accounts,
    count(*) filter (where reserved_subpaise > 0) as reserved_accounts,
    count(*) filter (where ledger_mismatch) as ledger_mismatches,
    coalesce(sum(available_subpaise),0)::text as available_subpaise,
    coalesce(sum(reserved_subpaise),0)::text as reserved_subpaise,
    coalesce(sum(posted_subpaise),0)::text as posted_subpaise
  from wallet_exposure
), credit_payments as (
  select recharge_id, coalesce(sum(units) filter (where kind='manual_purchase'),0) as purchased,
    coalesce(-sum(units) filter (where kind='manual_purchase_refund'),0) as refunded
  from public.ai_credit_unit_ledger group by recharge_id
), credit_movements as (
  select recharge_id,reservation_id,-sum(units) as used
  from public.ai_purchased_credit_usage_movements group by recharge_id,reservation_id
), credit_allocations as (
  select a.recharge_id,a.reservation_id,a.held_units,a.used_units,
    coalesce(m.used,0) as net_used,
    r.brand_id<>o.brand_id or r.purchased_units_reserved is null or o.credit_units is null
      or (a.used_units is null) is distinct from (r.status in ('reserved','unknown'))
      or coalesce(m.used,0)<0 or coalesce(m.used,0)>coalesce(a.used_units,0) as mismatch
  from public.ai_purchased_credit_allocations a
  join public.ai_wallet_reservations r on r.id=a.reservation_id
  join public.ai_wallet_recharges o on o.id=a.recharge_id
  left join credit_movements m on m.recharge_id=a.recharge_id and m.reservation_id=a.reservation_id
), credit_by_order as (
  select recharge_id,coalesce(sum(held_units) filter (where used_units is null),0) as open_units,
    sum(net_used) as used,bool_or(mismatch) as mismatch
  from credit_allocations group by recharge_id
), credit_by_reservation as (
  select reservation_id,sum(held_units) as allocated,sum(net_used) as used,bool_or(mismatch) as mismatch
  from credit_allocations group by reservation_id
), credit_orders as (
  select o.brand_id,o.review_required,l.recharge_id is not null as has_lot,
    coalesce(p.purchased,0) as purchased,coalesce(p.refunded,0) as refunded,
    coalesce(a.used,0) as used,coalesce(l.available_units,0) as available,coalesce(l.held_units,0) as held,
    case when o.status='paid' and o.credit_units is not null then
      l.recharge_id is null
      or p.purchased is distinct from o.credit_units::numeric
      or coalesce(p.refunded,0)<>(case when o.refund_reversed_at is null then 0 else o.credit_units end)
      or coalesce(p.purchased,0)-coalesce(p.refunded,0)-coalesce(a.used,0) is distinct from
        l.available_units::numeric+l.held_units
      or l.held_units is distinct from coalesce(a.open_units,0)
      or coalesce(a.mismatch,false)
    else l.recharge_id is not null or p.recharge_id is not null or a.recharge_id is not null end as mismatch
  from public.ai_wallet_recharges o
  left join public.ai_purchased_credit_lots l on l.recharge_id=o.id
  left join credit_payments p on p.recharge_id=o.id
  left join credit_by_order a on a.recharge_id=o.id
  where o.credit_units is not null or l.recharge_id is not null or p.recharge_id is not null
), credit_reservations as (
  select r.brand_id,r.status,
    coalesce(a.allocated,0) is distinct from r.purchased_units_reserved::numeric
      or coalesce(a.mismatch,false)
      or (r.status='settled' and coalesce(a.used,0) is distinct from r.prepaid_tokens_used::numeric)
      as mismatch
  from public.ai_wallet_reservations r
  left join credit_by_reservation a on a.reservation_id=r.id
  where r.purchased_units_reserved is not null or a.reservation_id is not null
), credit_order_totals as (
  select count(*) as orders,count(*) filter(where has_lot) as lots,
    count(*) filter(where mismatch) as order_mismatches,
    coalesce(sum(purchased),0)::text as purchased_units,coalesce(sum(refunded),0)::text as refunded_units,
    coalesce(sum(used),0)::text as used_units,coalesce(sum(held),0)::text as held_units,
    coalesce(sum(available) filter(where not review_required),0)::text as available_units,
    coalesce(sum(available) filter(where review_required),0)::text as review_units
  from credit_orders
), credit_reservation_totals as (
  select count(*) filter(where mismatch) as reservation_mismatches,
    count(*) filter(where status in ('reserved','unknown')) as unsettled_reservations
  from credit_reservations
), verified_paid_cycles as (
  select c.brand_id, c.subscription_id, c.period_end
  from public.ai_usage_cycles c
  join public.billing_subscription_payments p
    on p.payment_id=c.source_payment_id and p.subscription_id=c.subscription_id
    and p.period_start=c.period_start and p.period_end=c.period_end
  join public.billing_subscriptions s on s.id=c.subscription_id and s.brand_id=c.brand_id
  where c.cycle_kind='paid'
    and c.period_start<=transaction_timestamp() and c.period_end>transaction_timestamp()
), relevant_workspaces as (
  select brand_id from public.billing_subscriptions
  union select brand_id from public.billing_orders
  union select brand_id from public.ai_trial_limits where access_mode in ('paid','trial')
  union select brand_id from wallet_exposure
  union select brand_id from public.ai_wallet_reservations where status in ('reserved','unknown')
  union select brand_id from public.ai_wallet_recharges
  union select brand_id from public.ai_wallet_auto_topup_consents
), workspace_evidence as (
  select b.id as brand_id, b.is_active, s.plan_version, s.currency, s.amount_paise, s.paid_until,
    w.available_subpaise, w.reserved_subpaise, w.posted_subpaise,
    array_remove(array[
      case when s.plan_version<>'credit-subscription-inr-v1' then 'legacy_subscription' end,
      case when exists (select from public.billing_orders o where o.brand_id=b.id and o.status='activated')
        then 'legacy_paid_order' end,
      case when s.id is not null and o.owner_user_id is null then 'missing_owner_claim' end,
      case when o.owner_user_id is not null and s.owner_user_id<>o.owner_user_id
        then 'different_historical_billing_actor' end,
      case when s.paid_until>transaction_timestamp() and not exists (select from verified_paid_cycles c
        where c.brand_id=b.id and c.subscription_id=s.id and c.period_end=s.paid_until)
        then 'paid_through_without_current_invoice_cycle' end,
      case when l.enabled and l.access_mode='trial' and l.starts_at<=transaction_timestamp()
        and l.ends_at>transaction_timestamp() then 'active_trial_entitlement' end,
      case when l.enabled and l.access_mode='paid' and l.starts_at<=transaction_timestamp()
        and l.ends_at>transaction_timestamp() then 'active_paid_entitlement' end,
      case when s.provider_subscription_id is not null and s.provider_status not in ('cancelled','completed','expired')
        then 'nonterminal_subscription_mandate' end,
      case when s.provider_status='creating' and s.provider_subscription_id is null then 'unbound_subscription_creation' end,
      case when s.cancel_requested_at is not null and s.cancelled_at is null then 'subscription_cancellation_pending' end,
      case when s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required
        then 'subscription_payment_review' end,
      case when exists (select from public.billing_mandate_replacements r
        where r.subscription_id=s.id and r.activated_at is null and r.closed_at is null)
        then 'replacement_mandate_pending' end,
      case when exists (select from public.billing_paid_upgrade_intents u where u.subscription_id=s.id
        and u.applied_at is null and u.closed_aborted_at is null and u.closed_unstarted_at is null)
        then 'paid_upgrade_pending' end,
      case when w.available_subpaise>0 then 'legacy_prepaid_value' end,
      case when w.reserved_subpaise>0 then 'legacy_prepaid_hold' end,
      case when w.ledger_mismatch then 'legacy_ledger_mismatch' end,
      case when exists(select from credit_orders c where c.brand_id=b.id and c.mismatch)
        then 'purchased_credit_order_mismatch' end,
      case when exists(select from credit_reservations r where r.brand_id=b.id and r.mismatch)
        then 'purchased_credit_reservation_mismatch' end,
      case when exists (select from public.ai_wallet_reservations r where r.brand_id=b.id and r.status='reserved')
        then 'usage_in_flight' end,
      case when exists (select from public.ai_wallet_reservations r where r.brand_id=b.id and r.status='unknown')
        then 'unknown_usage_outcome' end,
      case when exists (select from public.billing_orders bo where bo.brand_id=b.id and bo.status='pending')
        then 'legacy_payment_order_pending' end,
      case when exists (select from public.ai_wallet_recharges r where r.brand_id=b.id
        and (r.status in ('intent','order_created','review') or r.review_required))
        then 'manual_recharge_pending_or_in_review' end,
      case when exists (select from public.ai_wallet_auto_topup_consents a
        left join public.ai_wallet_auto_topup_registrations r on r.consent_id=a.id
        where a.brand_id=b.id and a.provider_revoked_at is null
          and (a.disabled_at is null or a.provider_expires_at>transaction_timestamp()
            or (a.verified_at is null and r.late_token_closed_at is null and (
              (r.checkout_kind='standard_checkout' and r.checkout_opened_at is not null
                and r.mandate_expires_at>transaction_timestamp())
              or (r.provider_cancelled_at is null and r.checkout_expires_at>transaction_timestamp()
                and (r.checkout_kind<>'standard_checkout' or r.checkout_opened_at is not null or r.late_payment_id is not null))
            ))))
        then 'auto_recharge_consent_or_closure_pending' end,
      case when exists (select from public.ai_wallet_auto_topup_reservations r
        where r.brand_id=b.id and r.released_at is null and r.completed_at is null)
        then 'auto_recharge_debit_pending' end
    ],null) as flags
  from relevant_workspaces t
  join public.brands b on b.id=t.brand_id
  left join public.client_workspace_owners o on o.brand_id=b.id
  left join public.ai_trial_limits l on l.brand_id=b.id
  left join public.billing_subscriptions s on s.brand_id=b.id
  left join wallet_exposure w on w.brand_id=b.id
), review_counts as (
  select flag, count(*) as workspaces
  from workspace_evidence w cross join lateral unnest(w.flags) as codes(flag)
  group by flag
), credit_admission as (
  select jsonb_build_object(
    'trialSchemaPresent',to_regprocedure('public.customer_credit_trial_status(text,text)') is not null,
    'verifiedWorkspaceLinks',count(*),
    'businessesWithUnattemptedTrial',count(distinct vb.id) filter (
      where b.is_active and vb.trial_subscription_id is null and vb.trial_consumed_at is null
        and public.workspace_team_role(o.owner_user_id,b.id)='owner'
        and not exists (select from public.billing_subscriptions s where s.brand_id=b.id)
    )
  ) as inventory
  from public.billing_verified_business_workspaces l
  join public.billing_verified_businesses vb on vb.id=l.business_id
  join public.brands b on b.id=l.brand_id
  left join public.client_workspace_owners o on o.brand_id=l.brand_id
)
select jsonb_build_object(
  'asOf',transaction_timestamp(),
  'legacyContracts', coalesce((select jsonb_agg(to_jsonb(c) order by c.plan_version,c.currency,c.amount_paise)
    from legacy_contracts c),'[]'::jsonb),
  'legacyOrders', coalesce((select jsonb_agg(to_jsonb(o) order by o.plan_version,o.currency,o.amount_paise)
    from legacy_orders o),'[]'::jsonb),
  'legacyWallet',(select to_jsonb(b) from balances b),
  'purchasedCredit',(select to_jsonb(o)||to_jsonb(r) from credit_order_totals o cross join credit_reservation_totals r),
  'unsettledUsageReservations',(select count(*) from public.ai_wallet_reservations where status in ('reserved','unknown')),
  'openRechargeIntents',(select count(*) from public.ai_wallet_recharges where status in ('intent','order_created')),
  'currentlyFundedPaidCycles',(select count(*) from verified_paid_cycles),
  'creditAdmission',(select inventory from credit_admission),
  'workspacesWithMigrationEvidence',(select count(*) from workspace_evidence where cardinality(flags)>0),
  'reviewCounts',coalesce((select jsonb_object_agg(flag,workspaces) from review_counts),'{}'::jsonb),
  'workspaceReview',case when current_setting('teviq.credit_migration_workspace_details',true)='on' then
    coalesce((select jsonb_agg(jsonb_build_object(
      'workspaceId',w.brand_id,'workspaceActive',w.is_active,'planVersion',w.plan_version,
      'currency',w.currency,'amountPaise',w.amount_paise,'paidThrough',w.paid_until,
      'legacyAvailableSubpaise',w.available_subpaise::text,'legacyReservedSubpaise',w.reserved_subpaise::text,
      'legacyPostedSubpaise',w.posted_subpaise::text,'flags',w.flags
    ) order by w.brand_id) from workspace_evidence w where cardinality(w.flags)>0),'[]'::jsonb)
  end
);

rollback;
