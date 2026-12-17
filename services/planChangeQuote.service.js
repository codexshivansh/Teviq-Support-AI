const { plans } = require('./billingCatalog.service');
function prorateUpgrade(current, target, start, end, now) {
  const remaining = BigInt(end - now);
  const duration = BigInt(end - start);
  const base = BigInt(target.amount_paise - current.amount_paise) * remaining;
  return {
    periodStart: new Date(start).toISOString(),
    periodEnd: new Date(end).toISOString(),
    // Display estimate rounded once to paise. Final charge policy is independent.
    estimatedAdditionalBasePaise: Number((2n * base + duration) / (2n * duration)),
    includedTokenIncrement: Number(BigInt(target.included_tokens_per_paid_cycle - current.included_tokens_per_paid_cycle) * remaining / duration)
  };
}

function quotePlanChange(subscription, targetPlanId, now = Date.now(), period) {
  const current = plans.find(plan => plan.id === subscription.plan_version);
  const target = plans.find(plan => plan.id === targetPlanId);
  if (!current || !target || current.id === target.id) throw new Error('invalid_plan_change');
  const paidUntil = Date.parse(subscription.paid_until);
  const accessStarted = Date.parse(subscription.access_started_at);
  if (!Number.isSafeInteger(now) || !Number.isFinite(paidUntil) || !Number.isFinite(accessStarted) ||
      accessStarted > now || paidUntil <= accessStarted) throw new Error('paid_subscription_required');
  if (subscription.review_required || subscription.subscription_refund_review_required || subscription.renewal_charge_review_required || subscription.cancel_requested_at || subscription.cancelled_at ||
      !subscription.access_started_at || !subscription.paid_until ||
      !['active', 'authenticated'].includes(subscription.provider_status) || paidUntil <= now)
    throw new Error('paid_subscription_required');
  if (subscription.amount_paise !== current.amount_paise || subscription.currency !== current.currency)
    throw new Error('current_plan_mismatch');
  const upgrade = target.amount_paise > current.amount_paise;
  const start = Date.parse(period?.period_start);
  const end = Date.parse(period?.period_end);
  // A mid-cycle upgrade can leave the original lower-plan invoice as the
  // verified anchor for a downgrade. The invoice still proves the paid dates.
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < accessStarted || start > now || end !== paidUntil ||
      !Number.isSafeInteger(period.amount_paise) || period.amount_paise <= 0 ||
      (upgrade && period.amount_paise !== subscription.amount_paise)) {
    throw new Error('verified_paid_period_required');
  }
  return Object.freeze({
    currentPlanId: current.id,
    targetPlanId: target.id,
    direction: upgrade ? 'upgrade' : 'downgrade',
    currency: current.currency,
    currentMonthlyBasePaise: current.amount_paise,
    targetMonthlyBasePaise: target.amount_paise,
    targetIncludedTokensPerPaidCycle: target.included_tokens_per_paid_cycle,
    additionalBaseAmountPaise: upgrade ? target.amount_paise - current.amount_paise : 0,
    ...(upgrade ? { proration: prorateUpgrade(current, target, start, end, now) } : {}),
    currentAccessEndsAt: subscription.paid_until,
    proposedEffectiveAt: upgrade ? 'after_verified_extra_payment_and_mandate_replacement' : subscription.paid_until,
    requiresFreshMandate: true,
    noNewTrial: true,
    taxAndGatewayChargesIncluded: false
  });
}

// Estimate from the funded meter. Concurrent reservations can change availability before checkout.
async function projectedIncludedUsage(db, subscription, period, increment) {
  const { data: cycle, error } = await db.from('ai_usage_cycles')
    .select('included_allowance::text,included_used::text,included_reserved::text')
    .eq('brand_id', subscription.brand_id)
    .eq('subscription_id', subscription.id)
    .eq('cycle_kind', 'paid')
    .eq('source_payment_id', period.payment_id)
    .eq('period_start', period.period_start)
    .eq('period_end', period.period_end)
    .maybeSingle();
  if (error) throw error;
  if (!cycle) return null;
  const counters = [cycle.included_allowance, cycle.included_used, cycle.included_reserved];
  if (!counters.every(value => typeof value === 'string' && /^\d+$/.test(value))) {
    throw new Error('invalid_usage_cycle');
  }
  const [allowance, used, reserved] = counters.map(BigInt);
  const available = allowance - used - reserved;
  if (available < 0n) throw new Error('invalid_usage_cycle');
  return {
    used: used.toString(),
    reserved: reserved.toString(),
    available: available.toString(),
    projectedAvailable: (available + BigInt(increment)).toString()
  };
}

module.exports = { quotePlanChange, projectedIncludedUsage };
