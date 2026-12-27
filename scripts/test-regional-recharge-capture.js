const assert = require('node:assert/strict');
const { test } = require('node:test');
const { verifyRegionalPrepaidRechargeCapture: verify, readRegionalPrepaidRechargeCapture: readCapture, postRegionalPrepaidRechargeCapture: postCapture } = require('../services/regionalRechargeCapture.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { rehearseRegionalRechargeCapture, postReviewedRegionalRechargeCapture } = require('../services/regionalRechargeReconciliation.service');

const examples = [
  { market: 'india', currency: 'INR', priceVersion: 'credit-recharge-inr-v2', totalMinor: 23_600 },
  { market: 'international', currency: 'USD', priceVersion: 'credit-recharge-usd-v1', totalMinor: 421 },
  { market: 'india', currency: 'INR', priceVersion: 'credit-recharge-inr-v3', totalMinor: 19_900 }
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
  test(`verifies exact ${example.priceVersion} order, capture and adjustment evidence`, () => {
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

test('reads exact INR and USD capture evidence through the Test Mode gateway', async () => {
  for (const example of examples) {
    const input = fixture(example);
    const { gateway, requests } = providerFixture(input);
    assert.deepEqual(await readCapture({ ...input, gateway }), verify(input));
    assert.deepEqual(requests.sort(), [
      '/v1/disputes?count=100&skip=0',
      '/v1/orders/order_QaCapture',
      '/v1/orders/order_QaCapture/payments',
      '/v1/payments/pay_QaCapture',
      '/v1/payments/pay_QaCapture/refunds?count=100&skip=0'
    ]);
  }
});

test('rejects a matching dispute discovered on a subsequent provider page', async () => {
  const input = fixture();
  const otherDisputes = Array.from({ length: 100 }, (_, index) => ({
    entity: 'dispute', id: `disp_Other${index}`, payment_id: 'pay_Other'
  }));
  const { gateway } = providerFixture(input, [
    { entity: 'collection', count: 100, has_more: true, items: otherDisputes },
    { entity: 'collection', count: '1', has_more: false, items: [
      { entity: 'dispute', id: 'disp_Matching', payment_id: input.payment.id }
    ] }
  ]);
  await assert.rejects(readCapture({ ...input, gateway }), /regional_recharge_adjustment_review_required/);
});

test('fails closed on unavailable or incomplete dispute read-back', async () => {
  const input = fixture();
  for (const page of [null, { entity: 'collection', count: 0, has_more: true, items: [] },
    { entity: 'collection', count: 0, items: [] }]) {
    const { gateway } = providerFixture(input, [page]);
    await assert.rejects(readCapture({ ...input, gateway }), /payment_provider_unavailable|incomplete_dispute_evidence/);
  }
  const { gateway, requests } = providerFixture(input);
  await assert.rejects(readCapture({ ...input, gateway, workspaceId: 'another-workspace' }), /invalid_regional_recharge_quote/);
  assert.deepEqual(requests, []);
});

test('hands exact verified capture terms to the gated atomic posting RPC', async () => {
  for (const terms of examples) {
    const input = fixture(terms);
    const { gateway, requests } = providerFixture(input);
    const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
    const env = {
      NODE_ENV: 'staging', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
      PRODUCTION_SUPABASE_URL: 'https://prod-fixture.supabase.co', BILLING_TEST_ENABLED: 'true',
      CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', REGIONAL_PREPAID_POSTING_TEST_ENABLED: 'true',
      REGIONAL_PREPAID_POSTING_TEST_BRAND: input.workspaceId, RAZORPAY_KEY_ID: gateway.keyId
    };
    const calls = [];
    let outcome = 'capture_receipt_required';
    const db = { rpc: async (name, args) => {
      calls.push([name, args]);
      return { data: outcome };
    } };
    const deps = { db, gateway, env };
    await assert.rejects(postCapture(input, { ...deps, env: { ...env, NODE_ENV: 'production' } }),
      /regional_prepaid_posting_unavailable/);
    await assert.rejects(postCapture({ ...input, workspaceId: 'other-workspace' }, deps),
      /regional_prepaid_posting_unavailable/);
    assert.deepEqual(requests, []);
    assert.deepEqual(calls, []);
    assert.equal(await postCapture(input, deps), 'capture_receipt_required');
    assert.deepEqual(calls, [['post_verified_regional_prepaid_capture', {
      p_id: input.quote.rechargeId, p_brand: input.workspaceId, p_order: input.order.id, p_payment: input.payment.id,
      p_price_version: terms.priceVersion, p_currency: terms.currency, p_total_minor: terms.totalMinor
    }]]);
    outcome = 'already_posted';
    assert.equal(await postCapture(input, deps), 'already_posted');
  }
});

function providerFixture(input, disputePages = [{ entity: 'collection', count: '0', has_more: false, items: [] }]) {
  const requests = [];
  const gateway = createBillingGateway({
    keyId: 'rzp_test_mock', keySecret: 'mock',
    async fetchImpl(rawUrl, options) {
      assert.equal(options.method, 'GET');
      const url = new URL(rawUrl);
      requests.push(url.pathname + url.search);
      const response = {
        '/v1/orders/order_QaCapture': input.order,
        '/v1/orders/order_QaCapture/payments': { count: input.orderPayments.length, items: input.orderPayments },
        '/v1/payments/pay_QaCapture': input.payment,
        '/v1/payments/pay_QaCapture/refunds': { entity: 'collection', count: 0, items: [] }
      };
      const body = url.pathname === '/v1/disputes'
        ? disputePages[Number(url.searchParams.get('skip')) / 100]
        : response[url.pathname];
      return { ok: Boolean(body), json: async () => body };
    }
  });
  return { gateway, requests };
}


test('operator rehearsal binds fresh provider reads to the saved signed payment and repeats evidence authorization', async () => {
  const input = fixture(examples[1]);
  const epoch = 1797879999;
  input.orderPayments[1].created_at = epoch;
  input.payment.created_at = epoch;
  const { gateway, requests } = providerFixture(input);
  const staging = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: staging, ISOLATED_TEST_SUPABASE_URL: staging,
    PRODUCTION_SUPABASE_URL: 'https://prod-fixture.supabase.co', BILLING_TEST_ENABLED: 'true',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', PLATFORM_TEAM_STAGING_ENABLED: 'true',
    REGIONAL_PREPAID_REVIEW_TEST_ENABLED: 'true', REGIONAL_PREPAID_REVIEW_TEST_BRAND: input.workspaceId,
    REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: gateway.keyId
  };
  const scope = { brandId: input.workspaceId, operatorId: 'user_RegionalOperator', quoteId: input.quote.rechargeId };
  const evidence = { quote: input.quote, receipt: { providerPaymentId: input.payment.id, paymentCreatedEpoch: epoch } };
  const ready = { status: 'ready', evidence };
  const calls = [];
  let first = ready;
  let second = ready;
  const db = { rpc: async (name, args) => {
    assert.equal(name, 'read_regional_prepaid_reconciliation_evidence');
    assert.deepEqual(args, {
      p_brand: scope.brandId, p_operator: scope.operatorId, p_quote: scope.quoteId, p_test_key_id: gateway.keyId
    });
    calls.push(name);
    return { data: calls.length === 1 ? first : second };
  } };
  const deps = { db, gateway, env };
  await assert.rejects(rehearseRegionalRechargeCapture(scope, { ...deps, env: {
    ...env, REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED: 'false'
  } }), /regional_reconciliation_unavailable/);
  assert.deepEqual(calls, []);
  assert.deepEqual(requests, []);

  for (const outcome of ['operator_unavailable', 'review_unavailable']) {
    first = { status: outcome };
    calls.length = 0;
    assert.equal(await rehearseRegionalRechargeCapture(scope, deps), outcome);
    assert.deepEqual(requests, []);
  }

  first = ready;
  calls.length = 0;
  assert.equal(await rehearseRegionalRechargeCapture(scope, deps), 'capture_verified');
  assert.equal(calls.length, 2);
  assert.equal(requests.length, 5);

  for (const [outcome, expected] of [
    [{ status: 'operator_unavailable' }, 'operator_unavailable'],
    [{ status: 'review_unavailable' }, 'review_unavailable'],
    [{ status: 'ready', evidence: { ...evidence, ownerId: 'user_NewOwner' } }, 'review_unavailable']
  ]) {
    second = outcome;
    calls.length = 0;
    assert.equal(await rehearseRegionalRechargeCapture(scope, deps), expected);
    assert.equal(calls.length, 2);
  }

  for (const [payment, attempt] of [[epoch + 1, epoch], [epoch, epoch + 1]]) {
    calls.length = 0;
    input.payment.created_at = payment;
    input.orderPayments[1].created_at = attempt;
    await assert.rejects(rehearseRegionalRechargeCapture(scope, deps), /regional_recharge_payment_mismatch/);
    assert.equal(calls.length, 1);
  }
});


test('operator posting passes only the fresh server evidence tuple to the fenced write RPC', async () => {
  const input = fixture();
  const epoch = 1797879999;
  input.orderPayments[1].created_at = epoch;
  input.payment.created_at = epoch;
  const { gateway, requests } = providerFixture(input);
  const staging = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: staging, ISOLATED_TEST_SUPABASE_URL: staging,
    PRODUCTION_SUPABASE_URL: 'https://prod-fixture.supabase.co', BILLING_TEST_ENABLED: 'true',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', PLATFORM_TEAM_STAGING_ENABLED: 'true',
    REGIONAL_PREPAID_REVIEW_TEST_ENABLED: 'true', REGIONAL_PREPAID_REVIEW_TEST_BRAND: input.workspaceId,
    REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: gateway.keyId,
    REGIONAL_PREPAID_POSTING_TEST_ENABLED: 'true', REGIONAL_PREPAID_POSTING_TEST_BRAND: input.workspaceId
  };
  const target = { brandId: input.workspaceId, operatorId: 'user_RegionalOperator', quoteId: input.quote.rechargeId };
  const scope = { p_brand: target.brandId, p_operator: target.operatorId, p_quote: target.quoteId, p_test_key_id: gateway.keyId };
  const evidence = {
    quote: input.quote, receipt: { providerPaymentId: input.payment.id, paymentCreatedEpoch: epoch, bodyDigest: 'signed' }
  };
  let outcome = 'posted';
  let initial = { status: 'ready', evidence };
  const calls = [];
  const db = { rpc: async (name, args) => {
    calls.push(name);
    if (name === 'read_regional_prepaid_operator_posting_evidence') {
      assert.deepEqual(args, scope);
      return { data: initial };
    }
    assert.equal(name, 'post_reviewed_regional_prepaid_capture');
    assert.deepEqual(args, { ...scope, p_evidence: evidence });
    assert.equal(requests.length % 5, 0);
    assert.ok(requests.length > 0);
    return { data: outcome };
  } };
  let authorized = true;
  const deps = { db, gateway, env, authorizePosting: async () => {
    assert.ok(requests.length > 0);
    assert.equal(requests.length % 5, 0);
    return authorized;
  } };
  await assert.rejects(postReviewedRegionalRechargeCapture(target, deps), /regional_reconciliation_unavailable/);
  assert.deepEqual(calls, []);
  assert.deepEqual(requests, []);
  env.REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED = 'true';
  for (outcome of ['posted', 'already_posted', 'operator_unavailable', 'review_mismatch']) {
    calls.length = 0;
    assert.equal(await postReviewedRegionalRechargeCapture({ ...target, evidence: 'client injection' }, deps), outcome);
    assert.deepEqual(calls, ['read_regional_prepaid_operator_posting_evidence', 'post_reviewed_regional_prepaid_capture']);
  }
  assert.equal(requests.length, 20);
  initial = { status: 'review_unavailable' };
  calls.length = 0;
  assert.equal(await postReviewedRegionalRechargeCapture(target, deps), 'review_unavailable');
  assert.deepEqual(calls, ['read_regional_prepaid_operator_posting_evidence']);
  assert.equal(requests.length, 20);
  initial = { status: 'ready', evidence };
  calls.length = 0;
  authorized = false;
  assert.equal(await postReviewedRegionalRechargeCapture(target, deps), 'operator_unavailable');
  assert.deepEqual(calls, ['read_regional_prepaid_operator_posting_evidence']);
  assert.equal(requests.length, 25);
  authorized = true;
  calls.length = 0;
  input.payment.created_at++;
  await assert.rejects(postReviewedRegionalRechargeCapture(target, deps), /regional_recharge_payment_mismatch/);
  assert.deepEqual(calls, ['read_regional_prepaid_operator_posting_evidence']);
});
