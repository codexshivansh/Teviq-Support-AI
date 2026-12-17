const assert = require('node:assert/strict');
const { quotePlanChange, projectedIncludedUsage } = require('../services/planChangeQuote.service');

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
assert.equal(upgrade.targetIncludedTokensPerPaidCycle, 6_000_000);
assert.equal(upgrade.direction, 'upgrade');
assert.equal(upgrade.currentAccessEndsAt, currentAccessEndsAt);
assert.equal(upgrade.noNewTrial, true);
assert.equal(upgrade.requiresFreshMandate, true);
assert.equal(upgrade.taxAndGatewayChargesIncluded, false);
const growth = { ...paid, plan_version: 'growth-test-v1', amount_paise: 319900 };
// A prior Starter invoice can remain the paid anchor after an upgrade.
const downgrade = quotePlanChange({ ...growth, provider_status: 'authenticated' }, 'starter-test-v1', now, period);
assert.equal(downgrade.additionalBaseAmountPaise, 0);
assert.equal(downgrade.currentMonthlyBasePaise, 319900);
assert.equal(downgrade.targetMonthlyBasePaise, 99900);
assert.equal(downgrade.proposedEffectiveAt, currentAccessEndsAt);
assert.equal(downgrade.targetIncludedTokensPerPaidCycle, 1_000_000);
for (const invalid of [null, { ...period, amount_paise: 0 }, { ...period, period_end: '2026-12-20T00:00:00Z' }]) {
  assert.throws(() => quotePlanChange(growth, 'starter-test-v1', now, invalid), /verified_paid_period_required/);
}
for (const patch of [
  { provider_status: 'completed' }, { paid_until: '2026-11-20T00:00:00Z' },
  { paid_until: null }, { paid_until: 'invalid' }, { paid_until: new Date(now).toISOString() },
  { access_started_at: 'invalid' }, { access_started_at: '2026-11-22T00:00:00Z' }, { access_started_at: null }, { review_required: true }, { renewal_charge_review_required: true },
  { cancel_requested_at: '2026-11-20T00:00:00Z' }, { amount_paise: 1 }
]) assert.throws(() => quotePlanChange({ ...paid, ...patch }, 'growth-test-v1', now, period));
assert.throws(() => quotePlanChange(paid, 'starter-test-v1', now));
assert.throws(() => quotePlanChange(paid, 'unknown', now));
assert.throws(() => quotePlanChange(paid, 'growth-test-v1', NaN));
console.log('PASS paid-plan change base quote, next-cycle downgrade and unsafe-state rejection');

async function testUsageProjection() {
  const tenant = { id: 'subscription-1', brand_id: 'brand-1' };
  const source = { ...period, payment_id: 'payment-1' };
  const filters = {
    brand_id: tenant.brand_id, subscription_id: tenant.id, cycle_kind: 'paid',
    source_payment_id: source.payment_id, period_start: source.period_start, period_end: source.period_end
  };
  const funded = { included_allowance: '1000000', included_used: '400000', included_reserved: '15000' };
  function meter(rows, error) {
    return { from(table) {
      assert.equal(table, 'ai_usage_cycles');
      const matches = {};
      return {
        select(fields) { assert.equal(fields, 'included_allowance::text,included_used::text,included_reserved::text'); return this; },
        eq(key, value) { matches[key] = value; return this; },
        maybeSingle() {
          assert.deepEqual(matches, filters);
          return { data: rows.find(row => Object.entries(matches).every(([k,v]) => row[k] === v)) || null, error };
        }
      };
    } };
  }
  const project = rows => projectedIncludedUsage(meter(rows), tenant, source, half.proration.includedTokenIncrement);
  const wrongRows = Object.keys(filters).map(key => ({ ...filters, ...funded, [key]: 'other' }));
  assert.equal(await project(wrongRows), null);
  assert.deepEqual(await project([...wrongRows, { ...filters, ...funded }]), {
    used: '400000', reserved: '15000', available: '585000', projectedAvailable: '1585000'
  });
  const huge = await project([{ ...filters, ...funded, included_allowance: '9007199254740995' }]);
  assert.equal(huge.projectedAvailable, '9007199255325995');
  for (const invalid of [{ included_used: '-1' }, { included_reserved: '700000' }, { included_allowance: null }]) {
    await assert.rejects(project([{ ...filters, ...funded, ...invalid }]), /invalid_usage_cycle/);
  }
  await assert.rejects(projectedIncludedUsage(meter([], Error('read failed')), tenant, source, 0), /read failed/);
  console.log('PASS payment-bound included token projection, reservations, isolation and exact integer balances');
}
testUsageProjection().catch(error => { console.error(error); process.exitCode = 1; });
