const assert = require('node:assert/strict');
const { test } = require('node:test');
const { verifyRegionalPrepaidRechargeCapture: verify } = require('../services/regionalRechargeCapture.service');

const examples = [
  { market: 'india', currency: 'INR', priceVersion: 'credit-recharge-inr-v2', totalMinor: 23_600 },
  { market: 'international', currency: 'USD', priceVersion: 'credit-recharge-usd-v1', totalMinor: 421 }
];

function fixture(commercial = examples[0]) {
  const workspaceId = 'qa-credit-workspace';
  const quote = Object.freeze({
    ...commercial, workspaceId, rechargeId: '61845706-3dca-425c-a56c-054e868ea13a', providerOrderId: 'order_QaCapture'
  });
  const order = {
    entity: 'order', id: quote.providerOrderId, receipt: quote.rechargeId, currency: quote.currency,
    amount: quote.totalMinor, amount_paid: quote.totalMinor, amount_due: 0, attempts: 2, status: 'paid',
    partial_payment: false, notes: {
      teviq_workspace_id: workspaceId, teviq_credit_price_version: quote.priceVersion, private_fixture_note: 'ignored'
    }
  };
  const captured = {
    entity: 'payment', id: 'pay_QaCapture', status: 'captured', captured: true, order_id: order.id,
    amount: quote.totalMinor, currency: quote.currency, amount_refunded: 0, refund_status: null
  };
  const failed = { ...captured, id: 'pay_QaFailed', status: 'failed', captured: false };
  const payment = { ...captured, amount_captured: quote.totalMinor, email: 'qa@example.invalid' };
  const adjustments = {
    providerPaymentId: payment.id, providerOrderId: order.id, currency: quote.currency,
    refundsComplete: true, disputesComplete: true, refunds: [], disputes: []
  };
  return { workspaceId, quote, order, orderPayments: [failed, captured], payment, adjustments };
}

for (const example of examples) {
  test(`verifies exact ${example.currency} order, capture and adjustment evidence`, () => {
    const input = fixture(example);
    const eligibility = verify(input);
    assert.deepEqual(eligibility, {
      workspaceId: input.workspaceId, rechargeId: input.quote.rechargeId, providerOrderId: input.order.id,
      providerPaymentId: input.payment.id, priceVersion: example.priceVersion, currency: example.currency,
      totalMinor: example.totalMinor
    });
    assert.ok(Object.isFrozen(eligibility));
    assert.deepEqual(verify(input), eligibility);
  });
}

test('rejects foreign workspace, legacy price versions and mismatching market or currency', () => {
  const input = fixture(examples[1]);
  assert.throws(() => verify({ ...input, workspaceId: 'qa-other-workspace' }), /invalid_regional_recharge_quote/);
  for (const patch of [{ workspaceId: 'qa-other-workspace' }, { market: 'india' }, { currency: 'INR' },
    { priceVersion: 'credit-recharge-inr-test-v1' }, { totalMinor: '421' }, { totalMinor: 0 },
    { totalMinor: Number.MAX_SAFE_INTEGER + 1 }, { providerOrderId: 'order_QaCapture\n' }, { rechargeId: 'unbound' }]) {
    assert.throws(() => verify({ ...input, quote: { ...input.quote, ...patch } }), /invalid_regional_recharge_quote/);
  }
});

test('requires the exact receipt, metadata and full paid order', () => {
  const input = fixture();
  for (const patch of [{ id: 'order_Foreign' }, { receipt: 'foreign' }, { currency: 'USD' }, { entity: 'payment' },
    { amount: input.order.amount + 1 }, { amount_paid: input.order.amount - 1 }, { amount_due: 1 }, { status: 'attempted' },
    { attempts: 1 }, { partial_payment: true }, { partial_payment: 'false' }, { notes: null }, { notes: [] },
    { notes: { ...input.order.notes, teviq_workspace_id: 'wrong-workspace' } },
    { notes: { ...input.order.notes, teviq_credit_price_version: {} } },
    { notes: { teviq_workspace_id: input.workspaceId } }]) {
    assert.throws(() => verify({ ...input, order: { ...input.order, ...patch } }), /regional_recharge_order_mismatch/);
  }
});

test('rejects uncertified, duplicated, foreign, refunded and inconsistent payment attempts', () => {
  const input = fixture(examples[1]);
  const [failed, captured] = input.orderPayments;
  const mismatch = /regional_recharge_payment_mismatch|payment_verification_failed/;
  for (const orderPayments of [[captured, { ...captured, id: 'pay_Second' }], [captured, captured],
    [failed, { ...failed, id: 'pay_Second' }], [captured, { ...failed, status: 'authorized' }], [captured, null],
    [failed, { ...captured, status: 'refunded' }], [failed, { ...captured, amount_refunded: 1 }],
    [captured, { ...failed, order_id: 'order_Foreign' }], [failed, { ...captured, currency: 'INR' }],
    [failed, { ...captured, amount_captured: captured.amount - 1 }]]) {
    assert.throws(() => verify({ ...input, orderPayments }), mismatch);
  }
  assert.throws(() => verify({ ...input, orderPayments: [captured] }), /regional_recharge_order_mismatch/);
});

test('rejects conflicting evidence on the independently read payment', () => {
  const input = fixture();
  for (const patch of [{ id: 'pay_Another' }, { id: 'pay_QaCapture\n' }, { order_id: 'order_Foreign' }, { currency: 'USD' },
    { amount: input.payment.amount - 1 }, { amount_captured: input.payment.amount - 1 }, { captured: false },
    { amount_refunded: 1 }, { refund_status: 'partial' }, { refund_status: undefined }, { dispute_status: 'open' },
    { disputed: true }, { status: 'refunded' }, { entity: 'order' }]) {
    assert.throws(() => verify({ ...input, payment: { ...input.payment, ...patch } }),
      /regional_recharge_payment_mismatch|payment_verification_failed/);
  }
});

test('requires conclusive refund and dispute observations for the same payment', () => {
  const input = fixture(examples[1]);
  const review = /regional_recharge_adjustment_review_required/;
  assert.throws(() => verify({ ...input, adjustments: undefined }), review);
  for (const patch of [{ providerOrderId: 'order_Foreign' }, { providerPaymentId: 'pay_Other' }, { currency: 'INR' },
    { refundsComplete: false }, { disputesComplete: false }, { refunds: null }, { disputes: [], disputesComplete: undefined },
    { refunds: [{ amount: 1, status: 'pending' }] }, { disputes: [{ id: 'disp_Review', status: 'open' }] }]) {
    assert.throws(() => verify({ ...input, adjustments: { ...input.adjustments, ...patch } }), review);
  }
});
