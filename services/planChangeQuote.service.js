const { plans } = require('./billingCatalog.service');

function quotePlanChange(subscription, targetPlanId, now = Date.now()) {
  const current = plans.find(plan => plan.id === subscription.plan_version);
  const target = plans.find(plan => plan.id === targetPlanId);
  if (!current || !target || current.id === target.id) throw new Error('invalid_plan_change');
  const paidUntil = Date.parse(subscription.paid_until);
  const accessStarted = Date.parse(subscription.access_started_at);
  if (!Number.isFinite(now) || !Number.isFinite(paidUntil) || !Number.isFinite(accessStarted) ||
      accessStarted > now || paidUntil <= accessStarted) throw new Error('paid_subscription_required');
  if (subscription.review_required || subscription.cancel_requested_at || subscription.cancelled_at ||
      !subscription.access_started_at || !subscription.paid_until ||
      subscription.provider_status !== 'active' || paidUntil <= now)
    throw new Error('paid_subscription_required');
  if (subscription.amount_paise !== current.amount_paise || subscription.currency !== current.currency)
    throw new Error('current_plan_mismatch');
  const upgrade = target.amount_paise > current.amount_paise;
  return Object.freeze({
    currentPlanId: current.id,
    targetPlanId: target.id,
    direction: upgrade ? 'upgrade' : 'downgrade',
    currency: current.currency,
    currentMonthlyBasePaise: current.amount_paise,
    targetMonthlyBasePaise: target.amount_paise,
    additionalBaseAmountPaise: upgrade ? target.amount_paise - current.amount_paise : 0,
    currentAccessEndsAt: subscription.paid_until,
    proposedEffectiveAt: upgrade ? 'after_verified_extra_payment_and_mandate_replacement' : subscription.paid_until,
    requiresFreshMandate: true,
    noNewTrial: true,
    taxAndGatewayChargesIncluded: false
  });
}

module.exports = { quotePlanChange };
