const assert = require('node:assert/strict');
const { createBillingGateway } = require('../services/billingGateway.service');
const { runTick } = require('../services/walletAutoTopupDispatch.service');

const brandId = 'wallet-qa';
const id = '44ab42e2-e1cb-4145-9c24-a3cae9f33d64';
const consentId = '31d51ce9-4291-4bea-bf13-6795f7fe6524';
const orderId = 'order_QaTopup';
const paymentId = 'pay_QaTopup';
const customer = 'cust_QaTopup';
const token = 'token_QaTopup$UPI';
const invoiceId = 'inv_QaTopupAuth';
const registrationOrder = 'order_QaTopupAuth';
const registrationPayment = 'pay_QaTopupAuth';
const notification = 'notification_QaTopup';
const now = Math.floor(Date.now() / 1000);
const delivered = now - 26 * 3600;
const due = delivered + 25 * 3600;

const env = {
  NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED: 'true',
  WALLET_AUTO_TOPUP_NOTICE_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'true',
  WALLET_AUTO_TOPUP_DISPATCH_TEST_ENABLED: 'true', WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: brandId,
  SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture'
};

function fixture() {
  const reservation = {
    id, brand_id: brandId, consent_id: consentId, currency: 'INR', total_paise: '59000',
    provider_order_id: orderId, notice_payment_after: due, notice_delivered_at: delivered
  };
  const consent = {
    id: consentId, currency: 'INR', brand_id: brandId, provider_customer_id: customer, provider_token_id: token,
    provider_max_debit_paise: 59000, provider_registration_payment_id: registrationPayment,
    verified_at: new Date((now - 864000) * 1000).toISOString(), provider_expires_at: new Date((now + 864000) * 1000).toISOString()
  };
  const registration = {
    consent_id: consentId, provider_customer_id: customer,
    provider_invoice_id: invoiceId, provider_order_id: registrationOrder
  };
  const invoice = {
    id: invoiceId, order_id: registrationOrder, customer_id: customer, payment_id: registrationPayment,
    receipt: 'wr_' + consentId.replaceAll('-', ''), currency: 'INR', status: 'paid', amount: 100, amount_paid: 100, amount_due: 0,
    customer_details: { id: customer, email: 'qa@example.invalid', contact: '+919876543210' }
  };
  const order = {
    id: orderId, entity: 'order', status: 'created', receipt: 'wa_' + id.replaceAll('-', ''), amount: 59000,
    amount_due: 59000, amount_paid: 0, currency: 'INR', attempts: 0, created_at: delivered,
    notification: { id: notification, token_id: token, payment_after: due, status: 'delivered', delivered_at: delivered }
  };
  const payment = {
    id: paymentId, order_id: orderId, token_id: token, customer_id: customer, currency: 'INR', amount: 59000, amount_refunded: 0,
    refund_status: null, status: 'captured', captured: true, method: 'upi', created_at: now + 1
  };
  const state = { reservation, consent, registration, invoice, order, payment, calls: [], ledger: 0, releases: 0, attempts: 0,
    providerOutcome: 'captured', tokenStatus: 'confirmed', claim: 'claimed', ready: true };
  const gateway = createBillingGateway({
    keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET,
    fetchImpl: async (url, req) => {
      const { pathname } = new URL(url);
      state.calls.push(`${req.method} ${pathname}`);
      let payload;
      if (pathname === '/v1/invoices/' + invoiceId) payload = invoice;
      else if (pathname === '/v1/customers/' + customer + '/tokens') payload = {
        count: 1, items: [{ id: token, method: 'upi', recurring: true, recurring_details: { status: state.tokenStatus } }]
      };
      else if (pathname === '/v1/orders/' + orderId) payload = order;
      else if (pathname === '/v1/orders/' + orderId + '/payments') payload = { count: 1, items: [payment] };
      else if (pathname === '/v1/payments/' + paymentId) payload = payment;
      else if (pathname === '/v1/payments/create/recurring' && req.method === 'POST') {
        assert.ok(reservation.dispatch_claimed_at);
        assert.deepEqual(JSON.parse(req.body), {
          email: 'qa@example.invalid', contact: '9876543210', amount: 59000, currency: 'INR', order_id: orderId,
          customer_id: customer, token, recurring: true, method: 'upi', description: 'Teviq prepaid wallet Auto Top-up'
        });
        state.attempts++;
        if (state.providerOutcome === 'timeout') throw new Error('provider-timeout');
        if (state.providerOutcome === 'mismatch') return { ok: true, json: async () => ({ razorpay_order_id: 'order_Foreign' }) };
        Object.assign(order, { status: 'paid', amount_paid: 59000, amount_due: 0, attempts: 1 });
        payload = { razorpay_order_id: orderId, razorpay_payment_id: paymentId };
      } else assert.fail('Unexpected provider call ' + pathname);
      return { ok: true, json: async () => structuredClone(payload) };
    }
  });
  const db = {
    from(table) {
      const filters = {};
      return {
        select() { return this; },
        eq(key, value) { filters[key] = value; return this; },
        maybeSingle() { return this.single(); },
        async single() {
          const record = {
            ai_wallet_auto_topup_reservations: reservation,
            ai_wallet_auto_topup_consents: consent,
            ai_wallet_auto_topup_registrations: registration
          }[table];
          assert.ok(record, table);
          assert.ok(Object.entries(filters).every(([key, value]) => record[key] === value), JSON.stringify(filters));
          return { data: structuredClone(record) };
        }
      };
    },
    async rpc(name, args) {
      state.calls.push(name);
      if (name === 'prepare_wallet_auto_topup_tick') {
        assert.equal(args.p_brand, brandId);
        return { data: state.ready && !reservation.dispatch_claimed_at && !reservation.released_at ? id : null };
      }
      assert.equal(args.p_id, id);
      assert.equal(args.p_brand, brandId);
      if (name === 'record_wallet_auto_topup_notice') {
        assert.equal(args.p_order, orderId);
        assert.equal(args.p_token, token);
        assert.equal(args.p_notice, notification);
        return { data: args.p_delivered_at === delivered ? 'delivered' : 'delivery_pending' };
      }
      if (name === 'claim_wallet_auto_topup_recurring_payment') {
        assert.equal(args.p_order, orderId);
        assert.equal(args.p_token, token);
        assert.equal(args.p_notice, notification);
        assert.equal(args.p_delivered, delivered);
        if (reservation.dispatch_claimed_at) return { data: 'reconciliation_required' };
        if (state.claim === 'claimed' || state.claim === 'lost') reservation.dispatch_claimed_at = new Date(now * 1000).toISOString();
        if (state.claim === 'lost') return { error: new Error('db-claim-lost') };
        return { data: state.claim };
      }
      if (name === 'release_wallet_auto_topup_before_dispatch') {
        assert.equal(reservation.dispatch_claimed_at, undefined);
        reservation.released_at = new Date().toISOString();
        state.releases++;
        return { data: 'released' };
      }
      assert.equal(name, 'post_verified_wallet_auto_topup_capture');
      assert.equal(args.p_total, 59000);
      assert.equal(args.p_payment, paymentId);
      assert.equal(args.p_order, orderId);
      state.ledger++;
      return { data: 'posted' };
    }
  };
  return { state, db, gateway, brandId, env };
}

async function main() {
  for (const change of [{ NODE_ENV: 'production' }, { SUPABASE_URL: 'https://wrong.supabase.co' },
    { RAZORPAY_KEY_ID: 'rzp_live_fixture' }, { WALLET_AUTO_TOPUP_DISPATCH_TEST_ENABLED: 'false' },
    { WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED: 'false' }, { WALLET_AUTO_TOPUP_NOTICE_TEST_ENABLED: 'false' },
    { WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND: 'other' }]) {
    const f = fixture();
    assert.equal(await runTick({ ...f, env: { ...env, ...change } }), 'disabled');
    assert.deepEqual(f.state.calls, []);
  }
  const valid = fixture();
  assert.equal(await runTick(valid), 'posted');
  assert.equal(valid.state.attempts, 1);
  assert.equal(valid.state.ledger, 1);
  assert.deepEqual(valid.state.calls.slice(0, 7), [
    'prepare_wallet_auto_topup_tick', 'GET /v1/invoices/' + invoiceId,
    'GET /v1/customers/' + customer + '/tokens', 'GET /v1/orders/' + orderId,
    'record_wallet_auto_topup_notice', 'claim_wallet_auto_topup_recurring_payment', 'POST /v1/payments/create/recurring'
  ]);
  assert.equal(await runTick(valid), 'idle');

  for (const [modify, outcome, releases] of [
    [s => { s.reservation.notice_payment_after = now + 30; }, 'notice_waiting', 0],
    [s => { s.order.notification.status = 'pending'; }, 'delivery_pending', 0],
    [s => { s.tokenStatus = 'cancelled'; }, 'authorization_required', 1],
    [s => { s.invoice.customer_details.id = 'cust_Foreign'; }, 'contact_unavailable', 1],
    [s => { s.invoice.payment_id = 'pay_Foreign'; }, 'contact_unavailable', 1],
    [s => { s.claim = 'closed'; }, 'closed', 0],
    [s => { s.claim = 'paid_cycle_required'; }, 'paid_cycle_required', 0],
    [s => { s.claim = 'spending_cap_reached'; }, 'spending_cap_reached', 1]
  ]) {
    const f = fixture();
    modify(f.state);
    assert.equal(await runTick(f), outcome);
    assert.equal(f.state.attempts, 0);
    assert.equal(f.state.ledger, 0);
    assert.equal(f.state.releases, releases);
  }
  for (const outcome of ['timeout', 'mismatch']) {
    const f = fixture();
    f.state.providerOutcome = outcome;
    assert.equal(await runTick(f), 'reconciliation_required');
    assert.equal(await runTick(f), 'idle');
    assert.equal(f.state.attempts, 1);
    assert.equal(f.state.releases, 0);
    assert.equal(f.state.ledger, 0);
  }

  const lost = fixture();
  lost.state.claim = 'lost';
  await assert.rejects(runTick(lost), /db-claim-lost/);
  assert.equal(await runTick(lost), 'idle');
  assert.equal(lost.state.attempts, 0);
  assert.equal(lost.state.releases, 0);

  const race = fixture();
  await Promise.all([runTick(race), runTick(race)]);
  assert.equal(race.state.attempts, 1);
  assert.equal(race.state.ledger, 1);
  console.log('PASS wallet Auto Top-up dispatch: staged gates, fresh evidence, one provider attempt, no ambiguous release or redispatch');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
