const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createPostpaidValuation } = require('../services/postpaidValuation.service');
const { getRegionalCreditRechargeVersion, quoteRegionalCreditRecharge, unitsPerCredit } = require('../services/creditBillingCatalog.service');

const rate = { rateVersion: 'usage-test-v1', currency: 'USD', amountMinor: 7, tokenQuantity: 1_000 };
const valuation = createPostpaidValuation(rate);
const base = {
  cap: { currency: rate.currency, rateVersion: rate.rateVersion, amountMinor: 7 },
  accruedTokens: 500,
  reservedTokens: 499,
  requestedTokens: 1
};

test('preserves fractions through aggregation and values zero and complete rate bundles exactly', () => {
  const whole = { wholeMinor: 7n, remainderNumerator: 0n, remainderDenominator: 1_000n };
  assert.deepEqual(valuation.valueUsage(1_000), whole);
  assert.deepEqual(valuation.valueUsage('0'), { ...whole, wholeMinor: 0n });
  assert.deepEqual(valuation.valueUsage('1'), { ...whole, wholeMinor: 0n, remainderNumerator: 7n });

  const toNumerator = ({ wholeMinor, remainderNumerator, remainderDenominator }) =>
    wholeMinor * remainderDenominator + remainderNumerator;
  const portions = [1n, 300n, 599n, 100n];
  assert.equal(portions.map(tokens => toNumerator(valuation.valueUsage(tokens))).reduce((total, n) => total + n, 0n),
    toNumerator(valuation.valueUsage(portions.reduce((total, n) => total + n, 0n))));
});

test('checks stored accrual, live holds and new hold at and past the exact cap', () => {
  const expected = { fitsCap: true, projectedTokens: 1_000n };
  assert.deepEqual(valuation.checkExposure(base), expected);
  assert.deepEqual(valuation.checkExposure({ ...base }), expected);
  assert.deepEqual(valuation.checkExposure({ ...base, requestedTokens: 2 }), {
    fitsCap: false, projectedTokens: 1_001n
  });
  const zeroCap = { cap: { ...base.cap, amountMinor: 0 }, accruedTokens: 0, reservedTokens: 0 };
  assert.deepEqual(valuation.checkExposure({ ...zeroCap, requestedTokens: 0 }), { fitsCap: true, projectedTokens: 0n });
  assert.deepEqual(valuation.checkExposure({ ...zeroCap, requestedTokens: 1 }), { fitsCap: false, projectedTokens: 1n });
});

test('rejects mismatched currency or price version, even with sufficient nominal cap', () => {
  assert.throws(() => valuation.checkExposure({ ...base, cap: { ...base.cap, currency: 'INR' } }), /currency and version/);
  assert.throws(() => valuation.checkExposure({ ...base, cap: { ...base.cap, rateVersion: 'usage-test-v2' } }), /currency and version/);
  assert.throws(() => valuation.checkExposure({ ...base, cap: null }), /currency and version/);
});

test('requires positive exact rate terms and nonnegative exact counters and caps', () => {
  for (const invalid of [-1, 0, '01', '1\n', 0.1, Infinity, NaN, 1e20, true, '', null, undefined]) {
    assert.throws(() => createPostpaidValuation({ ...rate, amountMinor: invalid }), /amountMinor/);
    assert.throws(() => createPostpaidValuation({ ...rate, tokenQuantity: invalid }), /tokenQuantity/);
  }
  assert.throws(() => createPostpaidValuation({ ...rate, currency: 'USd' }), /currency/);
  assert.throws(() => createPostpaidValuation({ ...rate, currency: 'USD\n' }), /currency/);
  assert.throws(() => createPostpaidValuation({ ...rate, rateVersion: 'usage-test-v1\n' }), /rate version/);
  assert.throws(() => valuation.valueUsage(0.001), /tokens/);
  assert.throws(() => valuation.valueUsage(-1n), /tokens/);
  assert.throws(() => valuation.checkExposure({ ...base, cap: { ...base.cap, amountMinor: -1 } }), /cap.amountMinor/);
  assert.throws(() => valuation.checkExposure({ ...base, accruedTokens: -1 }), /accruedTokens/);
  assert.throws(() => valuation.checkExposure({ ...base, reservedTokens: 0.01 }), /reservedTokens/);
  assert.throws(() => valuation.checkExposure({ ...base, requestedTokens: '1e3' }), /requestedTokens/);
});

test('handles values beyond JavaScript safe integers with bounded exact intermediates', () => {
  const max = 9_223_372_036_854_775_807n;
  const large = createPostpaidValuation({ ...rate, amountMinor: max, tokenQuantity: max.toString() });
  assert.deepEqual(large.valueUsage(max.toString()), {
    wholeMinor: max, remainderNumerator: 0n, remainderDenominator: max
  });
  const largeExposure = { ...base, cap: { ...base.cap, amountMinor: max.toString() },
    accruedTokens: max - 1n, reservedTokens: 1n, requestedTokens: 0n };
  assert.deepEqual(large.checkExposure(largeExposure), { fitsCap: true, projectedTokens: max });
  assert.throws(() => large.checkExposure({ ...largeExposure, requestedTokens: 1n }), /Projected tokens/);
  assert.throws(() => large.valueUsage(max + 1n), /tokens/);
  assert.throws(() => large.checkExposure({ ...largeExposure, cap: { ...base.cap, amountMinor: max + 1n } }),
    /cap.amountMinor/);

  const expensive = createPostpaidValuation({ ...rate, amountMinor: max, tokenQuantity: max - 1n });
  assert.throws(() => expensive.valueUsage(max), /Usage value/);
  assert.deepEqual(expensive.checkExposure(largeExposure), { fitsCap: false, projectedTokens: max });
});

test('prepaid price changes preserve exact fractional valuation of the existing postpaid tariffs', () => {
  for (const [market, currency, version, amountMinor, prepaidMinor] of [
    ['india', 'INR', 'credit-recharge-inr-v2', 20_000, 19_900],
    ['international', 'USD', 'credit-recharge-usd-v1', 399, 399]
  ]) {
    const recharge = getRegionalCreditRechargeVersion(market, version);
    const tokenQuantity = recharge.priceQuantity * unitsPerCredit;
    const regional = createPostpaidValuation({ rateVersion: recharge.version, currency: recharge.currency,
      amountMinor: recharge.amountMinor, tokenQuantity });
    const prepaid = quoteRegionalCreditRecharge(market, 1_000, 0);
    assert.deepEqual([prepaid.currency, prepaid.netMinor, tokenQuantity], [currency, prepaidMinor, 1_000_000]);
    assert.deepEqual(regional.valueUsage(tokenQuantity), {
      wholeMinor: BigInt(amountMinor), remainderNumerator: 0n, remainderDenominator: 1_000_000n
    });
    assert.deepEqual(regional.valueUsage(1), {
      wholeMinor: 0n, remainderNumerator: BigInt(amountMinor), remainderDenominator: 1_000_000n
    });
    const projected = { cap: { rateVersion: recharge.version, currency, amountMinor },
      accruedTokens: tokenQuantity - 2, reservedTokens: 1, requestedTokens: 1 };
    assert.equal(regional.checkExposure(projected).fitsCap, true);
    assert.equal(regional.checkExposure({ ...projected, requestedTokens: 2 }).fitsCap, false);
  }
});
