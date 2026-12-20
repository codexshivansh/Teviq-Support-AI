-- Aggregate inventory for migration review. No authority, payment or ledger changes are made.
begin isolation level repeatable read read only;
set local statement_timeout = '12s';

with legacy_contracts as (
  select plan_version, currency, amount_paise, count(*) as subscriptions,
    count(*) filter (where paid_until > transaction_timestamp()) as paid_coverage,
    count(*) filter (where provider_status not in ('cancelled', 'completed', 'expired')) as nonterminal_subscriptions
  from public.billing_subscriptions
  group by plan_version, currency, amount_paise
), wallet_postings as (
  select brand_id, sum(amount_subpaise) as posted_subpaise
  from public.ai_credit_ledger group by brand_id
), wallet_exposure as (
  select a.brand_id, a.available_subpaise, a.reserved_subpaise, p.posted_subpaise
  from public.ai_credit_accounts a full join wallet_postings p using (brand_id)
), balances as (
  select count(*) filter (where available_subpaise > 0) as available_accounts,
    count(*) filter (where reserved_subpaise > 0) as reserved_accounts,
    count(*) filter (where brand_id is null or coalesce(posted_subpaise, 0) <>
      available_subpaise::numeric + reserved_subpaise) as ledger_mismatches
  from wallet_exposure
)
select jsonb_build_object(
  'legacyContracts', coalesce((select jsonb_agg(to_jsonb(c) order by c.plan_version, c.currency, c.amount_paise)
    from legacy_contracts c), '[]'::jsonb),
  'legacyWallet', (select to_jsonb(b) from balances b),
  'unsettledUsageReservations', (select count(*) from public.ai_wallet_reservations where status in ('reserved', 'unknown')),
  'openRechargeIntents', (select count(*) from public.ai_wallet_recharges where status in ('intent', 'order_created')),
  'currentlyFundedPaidCycles', (select count(*) from public.ai_usage_cycles
    where cycle_kind='paid' and source_payment_id is not null
      and period_start<=transaction_timestamp() and period_end>transaction_timestamp())
);

rollback;
