const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const express = require('express');
const autoTopup = require('../services/walletAutoTopupCapture.service');
const manual = require('../services/walletRecharge.service');
const upgrades = require('../services/paidUpgradeWebhook.service');
const walletMandate = require('../services/walletAutoTopupRegistration.service');
const { createRecoveryWorker, startWalletAutoTopupRecoveryWorker } = require('../services/walletAutoTopupRecovery.service');

const orderId = 'order_AutoTopup';
const paymentId = 'pay_AutoTopup';
const dispatch = 1797490000;
const reservation = {
  id: '3fbcddf2-3fbd-4733-88d3-da97008383ee', brand_id: 'qa-auto-topup', consent_id: 'consent-fixture',
  currency: 'INR', total_paise: '59000', provider_order_id: orderId, provider_payment_id: null,
  dispatch_claimed_at: new Date(dispatch * 1000 + 913).toISOString()
};
const consent = {
  id: reservation.consent_id, brand_id: reservation.brand_id, currency: 'INR',
  provider_customer_id: 'cust_Bound', provider_token_id: 'token_Bound$Value',
  verified_at: reservation.dispatch_claimed_at, disabled_at: new Date(dispatch * 1000 + 1000).toISOString()
};
const order = {
  id: orderId, amount: 59000, currency: 'INR', status: 'paid', amount_paid: 59000, amount_due: 0, attempts: 1,
  receipt: 'wa_' + reservation.id.replaceAll('-', '')
};
const capture = { id: paymentId, order_id: orderId, amount: 59000, currency: 'INR', status: 'captured', amount_refunded: 0 };
const payment = {
  ...capture, method: 'upi', captured: true, refund_status: null, created_at: dispatch,
  customer_id: consent.provider_customer_id, token_id: consent.provider_token_id
};
const expectedPost = {
  p_id: reservation.id, p_brand: reservation.brand_id, p_order: orderId, p_payment: paymentId,
  p_total: 59000, p_currency: 'INR'
};
const testEnv = {
  NODE_ENV: 'staging', RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fake-secret',
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture-service-key',
  RAZORPAY_WEBHOOK_SECRET: 'fixture-webhook-secret', BILLING_TEST_ENABLED: 'true',
  WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'true'
};
const refund = { id: 'rfnd_AutoTopup', payment_id: paymentId, amount: 1200, status: 'processed', currency: 'INR' };
const dispute = {
  id: 'disp_AutoTopup', payment_id: paymentId, amount: 3000, status: 'open', phase: 'chargeback',
  currency: 'INR', amount_deducted: null
};
assert.equal(autoTopup.enabled(testEnv), true);
assert.equal(autoTopup.enabled({ ...testEnv, NODE_ENV: 'production' }), false);
assert.equal(autoTopup.enabled({ ...testEnv, NODE_ENV: 'development' }), false);
assert.equal(autoTopup.enabled({ ...testEnv, SUPABASE_URL: 'https://elsewhere.supabase.co' }), false);
assert.equal(autoTopup.enabled({ ...testEnv, RAZORPAY_KEY_ID: 'rzp_live_fixture' }), false);
assert.equal(autoTopup.enabled({ ...testEnv, WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: undefined }), false);

function fixture() {
  const state = {
    reservation: { ...reservation }, consent: { ...consent }, order: { ...order }, payments: [{ ...capture }],
    payment: { ...payment }, tokens: [{ id: consent.provider_token_id, method: 'upi' }], refund: { ...refund }, dispute: { ...dispute }, calls: [], posts: [],
    adjustments: [], uncreditedClosures: [], recoveredRefunds: [], refundHistory: [], manualCalls: 0
  };
  const db = {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(key, value) { filters[key] = value; return this; },
        maybeSingle() { return this.single(); },
        async single() {
          const records = {
            billing_orders: null, ai_wallet_auto_topup_reservations: state.reservation,
            ai_wallet_auto_topup_consents: state.consent,
            ai_wallet_recharges: { id: 'manual', brand_id: 'manual-brand', owner_user_id: 'owner', provider_order_id: 'order_Manual' }
          };
          assert.ok(Object.hasOwn(records, table), table);
          const row = records[table];
          return { data: row && Object.entries(filters).every(([key, value]) => row[key] === value) ? row : null };
        }
      };
    },
    async rpc(name, input) {
      if (name === 'record_verified_wallet_auto_topup_adjustment') {
        assert.deepEqual({
          brand: input.p_brand, id: input.p_id, order: input.p_order, payment: input.p_payment,
          currency: input.p_currency, total: input.p_total
        }, { brand: reservation.brand_id, id: reservation.id, order: orderId, payment: paymentId, currency: 'INR', total: 59000 });
        state.adjustments.push(input);
        return { data: 'recorded' };
      }
      if (name === 'close_verified_uncredited_wallet_auto_topup_refund') {
        assert.deepEqual(input, expectedPost);
        const status = state.refundClosureResult || 'closed';
        if (status === 'closed') {
          state.uncreditedClosures.push(input);
          state.reservation.uncredited_refund_payment_id = input.p_payment;
        }
        return { data: status };
      }
      if (name === 'recover_uncredited_wallet_auto_topup_refund') {
        const {p_refund_ids,p_refund_paise,...scope}=input;
        assert.deepEqual(scope,expectedPost);
        state.recoveredRefunds.push({p_refund_ids,p_refund_paise});
        const status = state.recoveredRefundResult || 'closed';
        if (status === 'closed') state.reservation.uncredited_refund_payment_id = input.p_payment;
        return {data:status};
      }
      assert.equal(name, 'post_verified_wallet_auto_topup_capture');
      assert.deepEqual(input, expectedPost);
      state.posts.push(input);
      if (state.reservation.provider_payment_id) return { data: 'already_posted' };
      state.reservation.provider_payment_id = input.p_payment;
      return { data: 'posted' };
    }
  };
  const gateway = {
    async order(id) { assert.equal(id, orderId); state.calls.push('order'); return state.order; },
    async paymentsForOrder(id) { assert.equal(id, orderId); state.calls.push('attempts'); return state.payments; },
    async customerTokens(id) { assert.equal(id, consent.provider_customer_id); state.calls.push('tokens'); return state.tokens; },
    async payment(id) { assert.equal(id, paymentId); state.calls.push('payment'); return state.payment; },
    async refundsForPayment(id) { assert.equal(id,paymentId); state.calls.push('refunds'); return state.refundHistory; }
  };
  return { state, db, gateway };
}

async function verifyService() {
  const reconcile = (deps, hint = paymentId, id = orderId) => autoTopup.reconcile(id, hint, deps);
  const valid = fixture();
  assert.equal(await reconcile(valid), 'posted');
  assert.equal(await reconcile(valid), 'already_posted');
  assert.deepEqual(valid.state.calls, ['order', 'attempts', 'payment', 'order', 'attempts', 'payment']);

  const missingCustomer = fixture();
  delete missingCustomer.state.payment.customer_id;
  assert.equal(await reconcile(missingCustomer), 'posted');
  assert.equal(missingCustomer.state.calls.at(-1), 'tokens');
  for (const tokens of [[], [{ id: consent.provider_token_id, method: 'card' }],
    [{ id: consent.provider_token_id, method: 'upi' }, { id: consent.provider_token_id, method: 'upi' }]]) {
    const wrongScope = fixture();
    delete wrongScope.state.payment.customer_id;
    wrongScope.state.tokens = tokens;
    await assert.rejects(reconcile(wrongScope), /capture_evidence_mismatch/);
    assert.deepEqual(wrongScope.state.posts, []);
  }

  const unknown = fixture();
  assert.equal(await reconcile(unknown, null, 'order_Unknown'), 'unmatched');
  assert.deepEqual(unknown.state.calls, []);
  await assert.rejects(reconcile(unknown, paymentId, 'order_bad/other'), /invalid_provider_identity/);

  const needsReview = [
    [state => { state.reservation.dispatch_claimed_at = null; }, /dispatch_unverified/],
    [state => { state.consent.brand_id = 'other'; }, /capture_evidence_mismatch/],
    [state => { state.order.receipt = 'wrong'; }, /order_evidence_mismatch/],
    [state => { state.order.amount_paid = 50000; }, /capture_evidence_mismatch/],
    [state => { state.payment.token_id = 'token_Other'; }, /capture_evidence_mismatch/],
    [state => { state.payment.customer_id = 'cust_Other'; }, /capture_evidence_mismatch/],
    [state => { state.payment.amount = 50000; }, /capture_evidence_mismatch/],
    [state => { state.payment.currency = 'USD'; }, /capture_evidence_mismatch/],
    [state => { state.payment.order_id = 'order_Other'; }, /capture_evidence_mismatch/],
    [state => { state.payment.captured = false; }, /capture_evidence_mismatch/],
    [state => { state.payment.created_at = dispatch - 1; }, /capture_evidence_mismatch/],
    [state => { state.payment.refund_status = 'partial'; }, /capture_evidence_mismatch/],
    [state => { state.payment.amount_refunded = 59000; }, /capture_evidence_mismatch/],
    [state => { state.payments[0].status = 'refunded'; }, /refund_requires_review/],
    [state => { state.payments.push({ ...capture, id: 'pay_Duplicate' }); }, /duplicate_capture/],
    [state => { state.payments.push({ ...capture }); }, /incomplete_payment_evidence/],
    [state => { state.payments[0].order_id = 'order_Foreign'; }, /incomplete_payment_evidence/]
  ];
  for (const [change, error] of needsReview) {
    const attempt = fixture();
    change(attempt.state);
    await assert.rejects(reconcile(attempt), error);
    assert.deepEqual(attempt.state.posts, []);
  }

  const waiting = fixture();
  waiting.state.payments[0].status = 'authorized';
  assert.equal(await reconcile(waiting), 'pending');
  waiting.state.payments[0].status = 'failed';
  assert.equal(await reconcile(waiting), 'pending');
  waiting.state.payments[0].status = 'captured';
  waiting.state.order.attempts = 2;
  assert.equal(await reconcile(waiting), 'pending');
  waiting.state.order.attempts = 1;
  assert.deepEqual(waiting.state.posts, []);
  await assert.rejects(reconcile(waiting, 'pay_Unrelated'), /capture_evidence_mismatch/);
  waiting.gateway.payment = async () => { throw new Error('provider_offline'); };
  await assert.rejects(reconcile(waiting), /provider_offline/);
  assert.deepEqual(waiting.state.posts, []);
}

async function verifyUncreditedRefunds() {
  const fullRefund = () => {
    const f = fixture();
    Object.assign(f.state.payments[0], { status: 'refunded', amount_refunded: 59000 });
    Object.assign(f.state.payment, { status: 'refunded', refund_status: 'full', amount_refunded: 59000 });
    return f;
  };

  const recovered = fullRefund();
  assert.equal(await autoTopup.reconcile(orderId, paymentId, recovered), 'closed_refunded');
  assert.deepEqual(recovered.state.uncreditedClosures, [expectedPost]);
  assert.deepEqual(recovered.state.posts, []);
  recovered.gateway.order = async () => { throw new Error('terminal replay should use database evidence'); };
  assert.equal(await autoTopup.reconcile(orderId, paymentId, recovered), 'closed_refunded');
  await assert.rejects(autoTopup.reconcile(orderId, 'pay_Foreign', recovered), /capture_evidence_mismatch/);

  const blockedCases = [
    (state) => { state.refundClosureResult = 'incomplete_processed_refunds'; },
    (state) => { state.refundClosureResult = 'credit_posted'; },
    (state) => { state.payment.amount_refunded = 1200; },
    (state) => { state.payment.created_at--; },
    (state) => { state.order.attempts++; },
    (state) => { state.order.amount_due = 100; },
    (state) => { state.reservation.completed_at = reservation.dispatch_claimed_at; }
  ];
  for (const block of blockedCases) {
    const scenario = fullRefund();
    block(scenario.state);
    await assert.rejects(autoTopup.reconcile(orderId, paymentId, scenario), /refund_requires_review/);
    assert.deepEqual(scenario.state.uncreditedClosures, []);
    assert.deepEqual(scenario.state.posts, []);
  }
  const wrongToken = fullRefund();
  wrongToken.state.payment.token_id = 'token_Other';
  await assert.rejects(autoTopup.reconcile(orderId, paymentId, wrongToken), /capture_evidence_mismatch/);
  assert.deepEqual(wrongToken.state.uncreditedClosures, []);

  const firstSplit = {...refund,id:'rfnd_One',amount:25000};
  const secondSplit = {...refund,id:'rfnd_Two',amount:34000};
  const missed = fullRefund();
  missed.state.refundClosureResult = 'review_required';
  missed.state.refundHistory = [firstSplit,secondSplit,{...refund,id:'rfnd_Failed',status:'failed'}];
  await assert.rejects(autoTopup.reconcile(orderId, paymentId, missed), /refund_requires_review/);
  assert.equal(missed.state.calls.includes('refunds'),false);
  assert.equal(await autoTopup.reconcile(orderId, null, {...missed,recoverRefundEvidence:true}),'closed_refunded');
  assert.deepEqual(missed.state.recoveredRefunds, [{p_refund_ids:['rfnd_One','rfnd_Two'],p_refund_paise:[25000,34000]}]);
  assert.deepEqual(missed.state.posts,[]);

  for (const history of [
    [firstSplit],
    [firstSplit,{...secondSplit,status:'pending'}],
    [firstSplit,{...secondSplit,currency:'USD'}],
    [firstSplit,secondSplit,{...refund,id:'rfnd_StillPending',status:'pending'}],
    [firstSplit,{...secondSplit,amount:secondSplit.amount+1}]
  ]) {
    const f=fullRefund();
    f.state.refundClosureResult = 'incomplete_processed_refunds';
    f.state.refundHistory = history;
    await assert.rejects(autoTopup.reconcile(orderId, null, {...f,recoverRefundEvidence:true}), /refund_requires_review/);
    assert.deepEqual(f.state.recoveredRefunds,[]);
    assert.deepEqual(f.state.posts,[]);
  }
}

async function verifyWebhook() {
  const fixtureDb = fixture();
  const originalFetch = global.fetch;
  const providerCalls = [];
  const { state, db } = fixtureDb;
  const clientPath = require.resolve('@supabase/supabase-js');
  require(clientPath);
  require.cache[clientPath].exports = { createClient: () => db };
  upgrades.matchesVerifiedOrder = async () => false;
  manual.enabled = () => true;
  manual.enabledForBrand = brandId => brandId === 'manual-brand';
  let manualStatus = 'paid';
  manual.refresh = async input => {
    assert.deepEqual(input, { brandId: 'manual-brand', userId: 'owner', rechargeId: 'manual', expectedPaymentId: 'pay_Manual' });
    state.manualCalls++;
    return { status: manualStatus };
  };
  global.fetch = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.hostname !== 'api.razorpay.com') return originalFetch(url, options);
    assert.equal(options.method, 'GET');
    providerCalls.push(parsed.pathname);
    const response = {
      ['/v1/orders/' + orderId]: state.order,
      ['/v1/orders/' + orderId + '/payments']: { count: state.payments.length, items: state.payments },
      ['/v1/payments/' + paymentId]: state.payment,
      ['/v1/payments/' + paymentId + '/refunds/' + refund.id]: state.refund,
      ['/v1/disputes/' + dispute.id]: state.dispute
    }[parsed.pathname];
    assert.ok(response);
    return Response.json(response);
  };
  Object.assign(process.env, testEnv);
  const app = express();
  app.use(express.json({ verify: (req, res, body) => { req.rawBody = body; } }));
  app.use(require('../routes/billingWebhook.routes'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const sendEvent = async (event, payload, signed = true) => {
    const body = JSON.stringify({ event, payload });
    const signature = createHmac('sha256', testEnv.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    return (await fetch('http://127.0.0.1:' + server.address().port, {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-razorpay-signature': signed ? signature : '0' }
    })).status;
  };
  const send = (event, id = orderId, hint = paymentId, signed = true) => sendEvent(event, {
    order: { entity: { id } },
    ...(hint && { payment: { entity: { order_id: id, id: hint, amount: 1 } } })
  }, signed);
  try {
    assert.equal(await send('payment.captured', orderId, paymentId, false), 401);
    assert.equal(await send('payment.captured', orderId, null), 400);
    delete process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED;
    assert.equal(await send('payment.captured'), 503);
    assert.deepEqual(providerCalls, []);
    process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED = 'true';
    assert.equal(await send('payment.captured', 'order_Manual', 'pay_Manual'), 200);
    assert.equal(state.manualCalls, 1);
    manualStatus = 'order_created';
    assert.equal(await send('payment.captured', 'order_Manual', 'pay_Manual'), 503);
    assert.equal(state.manualCalls, 2);
    manual.enabledForBrand = () => false;
    assert.equal(await send('payment.captured', 'order_Manual', 'pay_Manual'), 200);
    assert.equal(state.manualCalls, 2);

    state.payments[0].status = 'authorized';
    assert.equal(await send('payment.captured'), 200);
    assert.deepEqual(state.posts, []);
    state.payments[0].status = 'captured';
    assert.equal(await send('payment.captured', orderId, 'pay_Foreign'), 503);
    assert.deepEqual(state.posts, []);
    assert.equal(await send('order.paid', orderId, null), 200);
    assert.equal(await send('payment.captured'), 200);
    assert.equal(state.posts.length, 2);
    assert.equal(state.reservation.provider_payment_id, paymentId);
    assert.ok(providerCalls.includes('/v1/payments/' + paymentId));

    const lateOrder = 'order_LateMandate';
    const latePayment = 'pay_LateMandate';
    let lateState = 'late_revocation_pending';
    let lateCalls = 0;
    const providerReads = providerCalls.length;
    walletMandate.reconcileStandardCapture = async (order, payment, dependencies) => {
      assert.equal(order, lateOrder);
      assert.equal(payment, latePayment);
      assert.equal(dependencies.deferLateRevocation, true);
      lateCalls++;
      return lateState;
    };
    Object.assign(process.env, {
      WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'true',
      WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: 'qa-wallet-mandate',
      WALLET_AUTO_TOPUP_STANDARD_CHECKOUT_TEST_ENABLED: 'true'
    });
    assert.equal(await send('payment.captured', lateOrder, latePayment, false), 401);
    assert.equal(await send('payment.captured', lateOrder, latePayment), 503);
    // The provider may deliver a capture after the operator pauses new enrollment.
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED = 'false';
    process.env.WALLET_AUTO_TOPUP_STANDARD_CHECKOUT_TEST_ENABLED = 'false';
    assert.equal(await send('payment.captured', lateOrder, latePayment, false), 401);
    assert.equal(await send('payment.captured', lateOrder, latePayment), 503);
    lateState = 'late_recovery_scheduled';
    assert.equal(await send('payment.captured', lateOrder, latePayment), 200);
    assert.equal(lateCalls, 3);
    assert.equal(state.posts.length, 2);
    assert.equal(providerCalls.length, providerReads);

    const sendRefund = (value = refund, signed = true) => sendEvent('refund.processed', { refund: { entity: value } }, signed);
    const sendDispute = () => sendEvent('payment.dispute.created', { dispute: { entity: dispute } });
    assert.equal(await sendRefund(refund, false), 401);
    assert.equal(await sendRefund(), 503, 'a signed refund is not sufficient without a matching provider read');
    state.payment.amount_refunded = 1200;
    assert.equal(await sendRefund({ ...refund, amount: 1000 }), 503);
    assert.deepEqual(state.adjustments, []);
    assert.equal(await sendRefund(), 200);
    assert.equal(state.adjustments[0].p_amount, 1200);
    assert.equal(state.adjustments[0].p_cumulative_refunded, 1200);
    state.dispute.currency = 'USD';
    assert.equal(await sendDispute(), 503);
    state.dispute.currency = 'INR';
    assert.equal(await sendDispute(), 200);
    assert.equal(state.adjustments[1].p_dispute_phase, 'chargeback');
    assert.equal(state.adjustments[1].p_dispute_status, 'open');
    assert.equal(state.adjustments[1].p_amount, 3000);
    assert.equal(state.adjustments.length, 2);
    process.env.NODE_ENV = 'production';
    assert.equal(await send('payment.captured'), 503);
    assert.equal(state.posts.length, 2);
  } finally {
    global.fetch = originalFetch;
    await new Promise(resolve => server.close(resolve));
  }
}

async function verifyRecoveryWorker() {
  const { state, db: captureDb, gateway } = fixture();
  const outcomes = ['refund', 'unavailable', 'evidence_conflict', 'pending', 'settled'];
  const jobs = outcomes.map((outcome, index) => ({ reservation_id: 'debit-' + index, order_id: orderId, outcome }));
  const handled = [];
  const reports = [];
  let active;
  let claims = 0;
  const db = {
    from: captureDb.from,
    async rpc(name, input) {
      if (name === 'post_verified_wallet_auto_topup_capture') return captureDb.rpc(name, input);
      if (name === 'claim_wallet_auto_topup_recovery') {
        claims++;
        assert.equal(active, undefined);
        const job = jobs.shift();
        if (!job) return { data: [] };
        active = { job, lease: input.p_lease };
        return { data: [job] };
      }
      assert.equal(name, 'finish_wallet_auto_topup_recovery');
      assert.deepEqual(input, { p_id: active.job.reservation_id, p_lease: active.lease, p_result: active.job.outcome });
      handled.push(input.p_result);
      active = undefined;
      return { data: true };
    }
  };
  const reconcile = async (id, hint, deps) => {
    assert.equal(id, orderId);
    assert.equal(hint, null, 'the worker can recover without a webhook payment ID');
    assert.equal(deps.gateway, gateway);
    assert.equal(deps.recoverRefundEvidence,true);
    switch (active.job.outcome) {
      case 'refund': throw new Error('wallet_auto_topup_refund_requires_review');
      case 'unavailable': throw new Error('private provider error that must not be logged');
      case 'evidence_conflict': throw new Error('wallet_auto_topup_capture_evidence_mismatch');
      case 'pending': return 'pending';
      default: return autoTopup.reconcile(id, hint, deps);
    }
  };
  const worker = createRecoveryWorker({ db, gateway, reconcile, report: message => reports.push(message) });
  const first = worker.drain();
  assert.equal(worker.drain(), first);
  assert.deepEqual(await first, { debits: { recovered: 0, pending: 0, errors: 3 }, lateMandates: null, verifiedMandates: null });
  assert.equal(claims, 3);
  assert.deepEqual(handled, outcomes.slice(0, 3));
  assert.deepEqual(state.posts, []);
  assert.deepEqual(await worker.drain(), { debits: { recovered: 1, pending: 1, errors: 0 }, lateMandates: null, verifiedMandates: null });
  assert.deepEqual(handled, outcomes);
  assert.deepEqual(state.posts, [expectedPost]);
  assert.deepEqual(reports, []);
  worker.stop();
  await worker.drain();
  assert.equal(claims, 6);
  assert.equal(startWalletAutoTopupRecoveryWorker({ ...testEnv, NODE_ENV: 'production' }), null);
}

async function verifyLateMandateRecovery() {
  const env = {
    ...testEnv,
    WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'false',
    WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: 'qa-wallet-mandate',
    WALLET_AUTO_TOPUP_STANDARD_CHECKOUT_TEST_ENABLED: 'false'
  };
  const jobs = [
    { order_id: 'order_FirstLate', payment_id: 'pay_FirstLate' },
    { order_id: 'order_SecondLate', payment_id: 'pay_SecondLate' },
    { order_id: 'order_WithoutWebhook', payment_id: null }
  ];
  const recovered = [];
  const reports = [];
  let claims = 0;
  let verifiedClaims = 0;
  const verifiedJobs = [
    { consent_id: 'confirmed', owner_user_id: 'wallet-owner' },
    { consent_id: 'pending', owner_user_id: 'wallet-owner' },
    { consent_id: 'unchanged', owner_user_id: 'wallet-owner' }
  ];
  const verified = [];
  const db = {
    async rpc(name, input) {
      if (name === 'claim_wallet_auto_topup_recovery') {
        return { error: new Error('private debit recovery error') };
      }
      assert.deepEqual(input, { p_brand: env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND });
      if (name === 'claim_verified_wallet_mandate_recovery') {
        verifiedClaims++;
        return { data: verifiedJobs };
      }
      assert.equal(name, 'claim_unresolved_wallet_checkout_recovery');
      claims++;
      return { data: claims === 1 ? jobs : [] };
    }
  };
  const gateway = {};
  const reconcileLateMandate = async (order, payment, deps, recoveryEnv) => {
    recovered.push({ order_id: order, payment_id: payment });
    assert.equal(deps.db, db);
    assert.equal(deps.gateway, gateway);
    assert.equal(deps.recoverLateCheckout, true);
    assert.equal(recoveryEnv, env);
    if (order === jobs[0].order_id) throw new Error('private late provider error');
    return payment ? 'confirmed' : 'pending';
  };
  const reconcileVerifiedMandate = async (input, deps) => {
    assert.equal(input.brandId, env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND);
    assert.equal(input.userId, 'wallet-owner');
    assert.deepEqual(deps, { db, gateway });
    verified.push(input.consentId);
    return input.consentId;
  };
  const report = message => reports.push(message);
  const worker = createRecoveryWorker({ db, gateway, env, reconcileLateMandate, reconcileVerifiedMandate, report });
  const lateRun = worker.drain();
  assert.equal(worker.drain(), lateRun);
  assert.deepEqual(await lateRun, {
    debits: { recovered: 0, pending: 0, errors: 1 },
    lateMandates: { recovered: 1, pending: 1, errors: 1 },
    verifiedMandates: { recovered: 1, pending: 1, errors: 0 }
  });
  assert.equal(claims, 1);
  assert.equal(verifiedClaims, 1);
  assert.deepEqual(recovered, jobs);
  assert.deepEqual(verified, verifiedJobs.map(job => job.consent_id));
  assert.deepEqual(reports, [
    '[wallet-auto-topup-recovery] Worker unavailable; outstanding leases can be reclaimed',
    '[wallet-auto-topup-recovery] Late mandate could not be reconciled'
  ]);

  for (const overrides of [
    { NODE_ENV: 'production' },
    { SUPABASE_URL: 'https://another.supabase.co' },
    { RAZORPAY_KEY_ID: 'rzp_live_fixture' },
    { WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'false' },
    { WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: '' }
  ]) {
    await createRecoveryWorker({ db, gateway, env: { ...env, ...overrides }, reconcileLateMandate, report }).drain();
  }
  assert.equal(claims, 1);
  worker.stop();
  await worker.drain();
  assert.equal(claims, 1);
  assert.equal(verifiedClaims, 1);
}

(async () => {
  await verifyService();
  await verifyUncreditedRefunds();
  await verifyRecoveryWorker();
  await verifyLateMandateRecovery();
  await verifyWebhook();
  console.log('PASS Auto Top-up signed capture, refund and dispute webhooks, independent evidence and recovery');
})().catch(error => { console.error(error); process.exitCode = 1; });
