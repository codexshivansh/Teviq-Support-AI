-- Closed provider-free usage fixtures retain their balances and audit rows.
-- A missing mandate alone can mean its creation response was lost.
create function public.billing_provider_subscription_candidates(p_limit integer, p_for_issues boolean)
returns setof public.billing_subscriptions language sql stable security invoker set search_path = '' as $$
  select subscription.*
  from public.billing_subscriptions subscription
  where (
    p_for_issues is not true or subscription.cancelled_at is null
    or subscription.review_required or subscription.renewal_charge_review_required
    or subscription.subscription_refund_review_required
  ) and not (
    subscription.provider_subscription_id is null
    and subscription.provider_plan_id = 'synthetic-no-provider'
    and subscription.consent_version in ('synthetic-hosted-usage-v1','synthetic-groq-recovery-v1','synthetic-wallet-alert-v1')
    and subscription.provider_status = 'active' and subscription.attempt_no = 1
    and subscription.cancel_requested_at is null and subscription.cancelled_at is null
    and not subscription.retry_required and not subscription.review_required
    and not subscription.renewal_charge_review_required and not subscription.subscription_refund_review_required
    and exists (
      select 1 from public.brands brand where brand.id = subscription.brand_id and brand.is_active is false
    )
    and not exists (
      select 1 from public.billing_subscription_attempt_archive attempt where attempt.subscription_id = subscription.id
    )
    and not exists (
      select 1 from public.billing_mandate_replacements replacement where replacement.subscription_id = subscription.id
    )
    and not exists (
      select 1 from public.billing_subscription_payments payment where payment.subscription_id = subscription.id
    )
    and not exists (
      select 1 from public.billing_paid_upgrade_quotes quote where quote.subscription_id = subscription.id
    )
  )
  order by
    case when p_for_issues then subscription.review_required end desc,
    case when p_for_issues then subscription.renewal_charge_review_required end desc,
    case when p_for_issues then subscription.subscription_refund_review_required end desc,
    case when p_for_issues then subscription.trial_ends_at end asc,
    case when p_for_issues is not true then subscription.last_checked_at end asc nulls first,
    subscription.id
  limit least(greatest(p_limit, 1), 201);
$$;

revoke all on function public.billing_provider_subscription_candidates(integer,boolean) from public, anon, authenticated;
grant execute on function public.billing_provider_subscription_candidates(integer,boolean) to service_role;
