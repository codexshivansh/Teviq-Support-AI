const assert = require('node:assert/strict');
const { quotePlanChange } = require('../services/planChangeQuote.service');

const now = Date.parse('2026-11-21T00:00:00Z');
const currentAccessEndsAt = '2026-12-19T00:00:00Z';
const paid = {
  plan_version: 'starter-test-v1', amount_paise: 99900, currency: 'INR',
  provider_status: 'active', access_started_at: '2026-11-18T00:00:00Z',
  paid_until: currentAccessEndsAt
};
const period = { period_start: '2026-11-19T00:00:00Z', period_end: currentAccessEndsAt, amount_paise: 99900 };
const upgrade = quotePlanChange(paid, 'growth-test-v1', now, period);
assert.deepEqual(upgrade.proration, {
  periodStart: '2026-11-19T00:00:00.000Z', periodEnd: '2026-12-19T00:00:00.000Z',
  estimatedAdditionalBasePaise: 205333, includedTokenIncrement: 4666666
});
const half = quotePlanChange(paid, 'standard-test-v1', Date.parse('2026-12-04T00:00:00Z'), period);
assert.equal(half.proration.estimatedAdditionalBasePaise, 75000);
assert.equal(half.proration.includedTokenIncrement, 1000000);
const lastMoment = quotePlanChange(paid, 'standard-test-v1', Date.parse(currentAccessEndsAt) - 1, period);
assert.equal(lastMoment.proration.includedTokenIncrement, 0);
for (const billingPeriod of [null, { ...period, amount_paise: 0 }, { ...period, period_end: '2026-12-20T00:00:00Z' }, { ...period, period_start: '2026-11-22T00:00:00Z' }]) {
  assert.throws(() => quotePlanChange(paid, 'growth-test-v1', now, billingPeriod), /verified_paid_period_required/);
}
assert.equal(upgrade.additionalBaseAmountPaise, 220000);
assert.equal(upgrade.currentMonthlyBasePaise, 99900);
assert.equal(upgrade.targetMonthlyBasePaise, 319900);
assert.equal(upgrade.direction, 'upgrade');
assert.equal(upgrade.currentAccessEndsAt, currentAccessEndsAt);
assert.equal(upgrade.noNewTrial, true);
assert.equal(upgrade.requiresFreshMandate, true);
assert.equal(upgrade.taxAndGatewayChargesIncluded, false);
const downgrade = quotePlanChange({ ...paid, plan_version: 'growth-test-v1', amount_paise: 319900 }, 'starter-test-v1', now);
assert.equal(downgrade.additionalBaseAmountPaise, 0);
assert.equal(downgrade.currentMonthlyBasePaise, 319900);
assert.equal(downgrade.targetMonthlyBasePaise, 99900);
assert.equal(downgrade.proposedEffectiveAt, currentAccessEndsAt);
for (const patch of [
  { provider_status: 'completed' }, { paid_until: '2026-11-20T00:00:00Z' },
  { paid_until: null }, { paid_until: 'invalid' }, { paid_until: new Date(now).toISOString() },
  { access_started_at: 'invalid' }, { access_started_at: '2026-11-22T00:00:00Z' }, { access_started_at: null }, { review_required: true },
  { cancel_requested_at: '2026-11-20T00:00:00Z' }, { amount_paise: 1 }
]) assert.throws(() => quotePlanChange({ ...paid, ...patch }, 'growth-test-v1', now, period));
assert.throws(() => quotePlanChange(paid, 'starter-test-v1', now));
assert.throws(() => quotePlanChange(paid, 'unknown', now));
assert.throws(() => quotePlanChange(paid, 'growth-test-v1', NaN));
console.log('PASS paid-plan change base quote, next-cycle downgrade and unsafe-state rejection');
