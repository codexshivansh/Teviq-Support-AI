const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const express = require('express');
const standard = require('../services/walletStandardCheckout.service');
const walletMandate = require('../services/walletAutoTopupRegistration.service');
const { reconcileStandardCapture } = walletMandate;

const now = Math.floor(Date.now() / 1000);
const iso = seconds => new Date(seconds * 1000).toISOString();
const input = { brandId: 'isolated-brand', userId: 'owner', name: 'QA', email: 'qa@example.com', contact: '9000090000' };
const consent = { id: '1f42988e-5044-4843-95fe-b74fcbe6df2b', total_paise: 50000, currency: 'INR' };
const registration = { checkout_kind: 'standard_checkout', created_at: iso(now - 8), checkout_expires_at: iso(now + 1800),
  mandate_expires_at: iso(now + 90 * 86400), provider_order_id: 'order_QA', provider_customer_id: 'cust_QA' };

function fixture() {
  const claims = [];
  const calls = [];
  const cancellations = [];
  const record = { ...registration };
  const order = { id: record.provider_order_id, receipt: 'wr_' + consent.id.replaceAll('-', ''), created_at: now - 5, amount: 100,
    currency: 'INR', status: 'created', attempts: 0, amount_paid: 0, amount_due: 100,
    notes: { teviq_wallet_customer: record.provider_customer_id, teviq_wallet_max: '50000',
      teviq_wallet_expiry: String(Date.parse(record.mandate_expires_at) / 1000), teviq_wallet_frequency: 'as_presented' } };
  const payment = { id: 'pay_QA', order_id: order.id, customer_id: record.provider_customer_id, captured: true, status: 'captured',
    currency: 'INR', method: 'upi', amount: 100, amount_refunded: 0, created_at: now - 2, token_id: 'token_QA$1' };
  const token = { id: 'token_QA$1', method: 'upi', recurring: true, recurring_details: { status: 'confirmed' },
    expired_at: Date.parse(record.mandate_expires_at) / 1000, created_at: now - 2 };
  const db = { async rpc(method, args) {
    claims.push([method, args]);
    if (method === 'open_wallet_standard_checkout') {
      record.checkout_opened_at = iso(now - 3);
      return { data: 'open' };
    }
    if (method === 'verify_wallet_standard_checkout') return { data: args.p_token ? 'verified' : 'review_required' };
    if (method === 'reconcile_late_wallet_mandate') {
      if (['cancelled', 'rejected'].includes(args.p_provider_status)) return { data: 'closed' };
      return { data: cancellations.length ? 'pending' : 'claimed' };
    }
    return { data: 'bound' };
  } };
  const gateway = { keyId: 'rzp_test_QA',
    async createWalletMandateCustomer(customer) {
      const reference = createHash('sha256').update(JSON.stringify([input.brandId, input.userId])).digest('hex');
      assert.equal(customer.reference, reference);
      return { id: record.provider_customer_id, email: input.email, contact: '+91' + input.contact,
        notes: { teviq_wallet_customer: reference } };
    },
    async createWalletMandateOrder(body) { calls.push(body); return order; },
    async order(id) { assert.equal(id, order.id); return order; },
    async paymentsForOrder(id) { assert.equal(id, order.id); return order.attempts ? [payment] : []; },
    async payment(id) { assert.equal(id, payment.id); return payment; },
    async customerTokens(id) { assert.equal(id, record.provider_customer_id); return [token]; },
    async cancelWalletMandate(customerId, tokenId) {
      cancellations.push([customerId, tokenId]);
      token.recurring_details.status = 'cancellation_initiated';
      throw new Error('lost provider response');
    }
  };
  const deps = { db, gateway };
  return { record, order, payment, token, claims, calls, cancellations, deps };
}

function capturedCheckoutFixture() {
  const f = fixture();
  const ownerConsent = { ...consent, brand_id: input.brandId, owner_user_id: input.userId };
  Object.assign(f.record, { consent_id: consent.id, checkout_opened_at: iso(now - 3) });
  const env = { NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'true',
    WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'false', WALLET_AUTO_TOPUP_STANDARD_CHECKOUT_TEST_ENABLED: 'false',
    WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: input.brandId,
    SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture' };
  const reads = { ai_wallet_auto_topup_consents: ownerConsent, ai_wallet_auto_topup_registrations: f.record,
    billing_subscriptions: { brand_id: input.brandId, owner_user_id: input.userId } };
  f.deps.db.from = name => {
    const matches = [];
    return {
      select() { return this; },
      eq(key, value) { matches.push([key, value]); return this; },
      async maybeSingle() {
        const row = reads[name];
        const valueFor = key => key === 'ai_wallet_auto_topup_consents.brand_id' ? ownerConsent.brand_id : row[key];
        const match = row && matches.every(([key, value]) => valueFor(key) === value);
        if (match && matches.some(([key]) => key === 'late_token_id')) {
          return { data: { consent_id: row.consent_id, ai_wallet_auto_topup_consents: { owner_user_id: ownerConsent.owner_user_id } } };
        }
        return { data: match ? row : null };
      }
    };
  };
  return { f, ownerConsent, env };
}

async function verifyCaptureDuringEnrollmentPause() {
  const { f, ownerConsent, env } = capturedCheckoutFixture();
  Object.assign(f.order, { status: 'paid', attempts: 1, amount_paid: 100, amount_due: 0 });
  const deliver = id => reconcileStandardCapture(f.order.id, id, f.deps, env);

  await assert.rejects(deliver('pay_Other'), /provider_evidence_mismatch/);
  ownerConsent.brand_id = 'another-brand';
  assert.equal(await deliver(f.payment.id), 'unmatched');
  assert.deepEqual(f.claims, []);

  ownerConsent.brand_id = input.brandId;
  f.token.recurring_details.status = 'initiated';
  assert.equal(await deliver(f.payment.id), 'authorization_pending');
  assert.deepEqual(f.claims, []);
  f.token.recurring_details.status = 'confirmed';
  assert.equal(await deliver(f.payment.id), 'authorized');
  assert.deepEqual(f.claims, [['verify_wallet_standard_checkout', {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId,
    p_order: f.order.id, p_customer: f.record.provider_customer_id, p_payment: f.payment.id,
    p_payment_at: iso(f.payment.created_at), p_token: f.token.id, p_expiry: f.record.mandate_expires_at
  }]]);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.cancellations, []);
}

async function verifyMissedCapture() {
  const { f, ownerConsent, env } = capturedCheckoutFixture();
  const poll = () => reconcileStandardCapture(f.order.id, null, { ...f.deps, recoverLateCheckout: true }, env);
  const order = f.deps.gateway.order;
  let orderReads = 0;
  f.deps.gateway.order = id => { orderReads++; return order(id); };
  assert.equal(await poll(), 'unchanged');
  assert.equal(orderReads, 0);
  ownerConsent.disabled_at = iso(now - 1);
  Object.assign(f.order, { status: 'attempted', attempts: 1 });
  f.payment.status = 'failed';
  assert.equal(await poll(), 'pending');
  assert.deepEqual(f.claims, []);
  assert.deepEqual(f.cancellations, []);
  Object.assign(f.order, { status: 'paid', amount_paid: 100, amount_due: 0 });
  f.payment.status = 'captured';
  assert.equal(await poll(), 'pending');
  assert.equal(f.claims[0][0], 'verify_wallet_standard_checkout');
  assert.equal(f.claims[0][1].p_payment, f.payment.id);
  assert.equal(f.claims[0][1].p_token, null);
  assert.deepEqual(f.cancellations, [['cust_QA', 'token_QA$1']]);
  assert.equal(await poll(), 'pending');
  assert.equal(f.cancellations.length, 1);
  f.token.recurring_details.status = 'cancelled';
  assert.equal(await poll(), 'confirmed');
  assert.equal(f.claims.at(-1)[1].p_provider_status, 'cancelled');
  assert.equal(f.cancellations.length, 1);
}

async function verifySignedLateCancellation() {
  const { f, ownerConsent, env } = capturedCheckoutFixture();
  ownerConsent.disabled_at = iso(now - 1);
  Object.assign(f.record, { late_payment_id: f.payment.id, late_token_id: f.token.id });
  Object.assign(f.order, { status: 'paid', attempts: 1, amount_paid: 100, amount_due: 0 });
  const previousReconcile = walletMandate.reconcileCancelledToken;
  walletMandate.reconcileCancelledToken = id => previousReconcile(id, env, () => f.deps);
  const order = f.deps.gateway.order;
  let orderReads = 0;
  f.deps.gateway.order = async id => { orderReads++; return order(id); };
  const rpc = f.deps.db.rpc;
  f.deps.db.rpc = async (name, args) => {
    assert.equal(name, 'reconcile_late_wallet_mandate');
    assert.deepEqual(args, {
      p_id: consent.id, p_brand: input.brandId, p_owner: input.userId,
      p_order: f.order.id, p_customer: f.record.provider_customer_id,
      p_payment: f.payment.id, p_token: f.token.id, p_provider_status: 'cancelled'
    });
    const outcome = await rpc(name, args);
    f.record.late_token_closed_at = iso(now);
    return outcome;
  };

  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  previousEnv.RAZORPAY_WEBHOOK_SECRET = process.env.RAZORPAY_WEBHOOK_SECRET;
  const secret = 'fixture-late-token-webhook-secret';
  Object.assign(process.env, env, { RAZORPAY_WEBHOOK_SECRET: secret });
  const app = express();
  app.use(express.json({ verify: (req, res, raw) => { req.rawBody = raw; } }), require('../routes/billingWebhook.routes'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  async function deliver(signed = true) {
    const body = JSON.stringify({ event: 'token.cancelled', payload: { token: {
      entity: { id: f.token.id, method: 'upi', recurring_details: { status: 'cancelled' } }
    } } });
    const response = await fetch('http://127.0.0.1:' + server.address().port, {
      method: 'POST', body, headers: {
        'content-type': 'application/json',
        'x-razorpay-signature': signed ? createHmac('sha256', secret).update(body).digest('hex') : 'invalid'
      }
    });
    return response.status;
  }
  try {
    assert.equal(await deliver(false), 401);
    ownerConsent.brand_id = 'foreign-workspace';
    assert.equal(await deliver(), 200);
    assert.equal(orderReads, 0);
    ownerConsent.brand_id = input.brandId;

    assert.equal(await deliver(), 503);
    assert.deepEqual(f.claims, []);
    assert.deepEqual(f.cancellations, []);
    f.token.recurring_details.status = 'cancelled';
    f.payment.token_id = 'token_Different';
    assert.equal(await deliver(), 503);
    assert.deepEqual(f.claims, []);
    f.payment.token_id = f.token.id;
    assert.equal(await deliver(), 200);
    assert.equal(f.claims.length, 1);
    const readsAfterClosure = orderReads;
    assert.equal(await deliver(), 200);
    assert.equal(orderReads, readsAfterClosure);
    assert.equal(f.claims.length, 1);
    assert.deepEqual(f.cancellations, []);
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    walletMandate.reconcileCancelledToken = previousReconcile;
    await new Promise(resolve => server.close(resolve));
  }
}

async function run() {
  await verifySignedLateCancellation();
  await verifyCaptureDuringEnrollmentPause();
  await verifyMissedCapture();
  const f = fixture();
  await standard.bind(input, consent, f.record, f.deps);
  assert.deepEqual(f.calls[0].mandateTerms, { max_amount: 50000, expire_at: f.token.expired_at, frequency: 'as_presented' });
  assert.equal(f.claims[0][0], 'bind_wallet_standard_checkout');
  assert.deepEqual(await standard.inspect(input, consent, f.record, f.deps), { status: 'awaiting_authorization' });
  assert.deepEqual(await standard.inspect(input, consent, f.record, f.deps, true), {
    status: 'awaiting_authorization', standardCheckout: { keyId: 'rzp_test_QA', orderId: 'order_QA', customerId: 'cust_QA' }
  });
  assert.equal(f.claims.at(-1)[0], 'open_wallet_standard_checkout');
  Object.assign(f.order, { status: 'paid', attempts: 1, amount_paid: 100, amount_due: 0 });
  const verify = (overrides = {}, scope = consent) => standard.inspect({ ...input, ...overrides }, scope, f.record, f.deps);
  const claimCount = f.claims.length;
  await assert.rejects(verify({ expectedPaymentId: 'pay_foreign' }), /provider_evidence_mismatch/);
  f.payment.customer_id = 'cust_Other';
  await assert.rejects(verify(), /provider_evidence_mismatch/);
  f.payment.customer_id = 'cust_QA';
  f.token.expired_at++;
  await assert.rejects(verify(), /provider_evidence_mismatch/);
  f.token.expired_at--;
  f.token.frequency = 'monthly';
  await assert.rejects(verify(), /provider_evidence_mismatch/);
  delete f.token.frequency;
  f.token.recurring_details.status = 'initiated';
  assert.deepEqual(await verify(), { status: 'authorization_pending' });
  f.token.recurring_details.status = 'confirmed';
  assert.equal(f.claims.length, claimCount);
  assert.deepEqual(await verify(), { status: 'authorized', verifiedExpiresAt: f.record.mandate_expires_at });
  assert.equal(f.claims.at(-1)[1].p_token, f.token.id);
  const history = { ...consent, provider_customer_id: f.record.provider_customer_id, provider_token_id: f.token.id,
    provider_registration_payment_id: f.payment.id, provider_authorized_at: iso(f.payment.created_at) };
  assert.equal((await standard.readVerifiedAuthorization(f.deps.gateway, history, f.record)).id, f.payment.id);
  const disabled = { ...consent, disabled_at: iso(now - 1) };
  const deferred = { ...f.deps, deferLateRevocation: true };
  assert.deepEqual(await standard.inspect({ ...input, expectedPaymentId: f.payment.id }, disabled, f.record, deferred),
    { status: 'late_recovery_scheduled' });
  assert.equal(f.claims.at(-1)[0], 'verify_wallet_standard_checkout');
  assert.equal(f.claims.at(-1)[1].p_payment, f.payment.id);
  assert.equal(f.claims.at(-1)[1].p_token, null);
  assert.equal(f.cancellations.length, 0);
  f.order.status = 'attempted';
  assert.deepEqual(await standard.inspect(input, disabled, f.record, deferred), { status: 'late_revocation_pending' });
  f.order.status = 'paid';
  assert.deepEqual(await verify({}, disabled), { status: 'late_revocation_pending' });
  assert.deepEqual(f.cancellations, [['cust_QA', 'token_QA$1']]);
  assert.equal(f.claims.at(-2)[1].p_token, null);
  assert.deepEqual(await verify({}, disabled), { status: 'late_revocation_pending' });
  assert.equal(f.cancellations.length, 1);
  f.payment.amount_refunded = 100;
  assert.equal(await standard.readVerifiedAuthorization(f.deps.gateway, history, f.record), null);
  f.token.recurring_details.status = 'cancelled';
  assert.deepEqual(await verify({}, disabled), { status: 'disabled', registrationCheckout: 'closed', lateMandateClosed: true });
  assert.deepEqual(await verify(), { status: 'registration_refunded' });

  const foreign = fixture();
  foreign.deps.gateway.createWalletMandateCustomer = async () => ({ id: 'cust_Other', email: input.email, contact: input.contact, notes: [] });
  await assert.rejects(standard.bind(input, consent, foreign.record, foreign.deps), /provider_evidence_mismatch/);
  assert.equal(foreign.calls.length, 0);
  foreign.order.notes.teviq_wallet_frequency = 'monthly';
  await assert.rejects(standard.inspect(input, consent, foreign.record, foreign.deps, true), /provider_evidence_mismatch/);
  assert.equal(foreign.claims.length, 0);
  const lost = fixture();
  const { gateway } = lost.deps;
  gateway.findOrdersByReceipt = async () => [lost.order];
  gateway.walletMandateCustomer = async () => gateway.createWalletMandateCustomer({
    reference: createHash('sha256').update(JSON.stringify([input.brandId, input.userId])).digest('hex')
  });
  assert.equal(await standard.recover(input, consent, lost.record, lost.deps), true);
  assert.equal(lost.calls.length, 0);
  gateway.findOrdersByReceipt = async () => [lost.order, lost.order];
  await assert.rejects(standard.recover(input, consent, lost.record, lost.deps), /provider_evidence_mismatch/);
  console.log('PASS Standard Checkout: server terms, exact owner payment and token, test keys, late capture, signed cancellation and no duplicate order');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
