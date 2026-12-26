const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const { createRegionalSubscriptionWebhook } = require('../routes/regionalSubscriptionWebhook.routes');

test('regional signed subscription ingress durably records evidence before provider read-back', async t => {
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture', RAZORPAY_KEY_SECRET: 'fixture',
    REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_PAID_CYCLE_TEST_BRAND: 'regional-qa',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'subscription-webhook-fixture', RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture'
  };
  const start = 1800000000;
  const subscription = { id: 'sub_RegionalUSD', entity: 'subscription', plan_id: 'plan_RegionalUSD', quantity: 1 };
  const payment = {
    id: 'pay_RegionalUSD', entity: 'payment', invoice_id: 'inv_RegionalUSD', order_id: 'order_RegionalUSD',
    status: 'captured', currency: 'USD', amount: 2099, captured: true, refund_status: null, amount_refunded: 0
  };
  const invoice = {
    id: payment.invoice_id, entity: 'invoice', subscription_id: subscription.id, payment_id: payment.id, order_id: payment.order_id,
    status: 'paid', currency: 'USD', amount: 2099, amount_paid: 2099, amount_due: 0, billing_start: start,
    billing_end: start + 30 * 86400, paid_at: start + 60
  };
  const event = { entity: 'event', account_id: 'acc_Fixture', event: 'subscription.charged',
    payload: { subscription: { entity: subscription }, payment: { entity: payment } } };
  const originalBody = JSON.stringify(event, null, 2);
  const digest = createHash('sha256').update(originalBody).digest('hex');
  const calls = [];
  let receiptStatus = 'ready';
  let readUnavailable = true;
  let providerReads = 0;
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/regional-subscription', createRegionalSubscriptionWebhook({ env,
    connect() {
      return { async rpc(name, args) {
        calls.push([name, args]);
        if (name === 'record_regional_subscription_charge_receipt') return { data: { status: receiptStatus, mandate: {
          providerSubscriptionId: subscription.id, providerPlanId: subscription.plan_id, currency: 'USD',
          totalMinor: 2099, firstDebitAt: new Date(start * 1000).toISOString()
        } } };
        assert.equal(name, 'record_verified_regional_paid_cycle');
        assert.equal(args.p_receipt, 'sha256:' + digest);
        assert.equal(args.p_currency, 'USD');
        receiptStatus = 'complete';
        return { data: 'recorded' };
      } };
    },
    createGateway({ keyId }) {
      providerReads++;
      assert.equal(calls.at(-1)[0], 'record_regional_subscription_charge_receipt');
      return { keyId, async get() {
        if (readUnavailable) throw new Error('fixture read failure');
        return { ...subscription, start_at: start, notes: { teviq_workspace_id: 'regional-qa' } };
      }, async invoice() { return invoice; }, async payment() { return payment; } };
    },
    createAdjustments({ keyId }) {
      return { keyId, async refundsForPayment() { return []; }, async disputesForPayment() { return []; } };
    }
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const sign = body => createHmac('sha256', env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET).update(body).digest('hex');
  const deliver = (body = originalBody, signature = sign(body), eventId = 'evt_signed_sub') =>
    fetch(`http://127.0.0.1:${server.address().port}/regional-subscription`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
      body, signal: AbortSignal.timeout(5000)
    });

  env.NODE_ENV = 'production';
  assert.equal((await deliver()).status, 404);
  env.NODE_ENV = 'staging';
  assert.equal((await deliver(originalBody, sign(JSON.stringify(event)))).status, 401);
  assert.equal((await deliver(JSON.stringify({ ...event, account_id: 'acc_Other' }))).status, 403);
  assert.equal((await deliver(JSON.stringify({ ...event, event: 'subscription.authenticated' }))).status, 200);
  assert.equal((await deliver(originalBody, sign(originalBody), '')).status, 400);
  assert.deepEqual(calls, []);

  assert.equal((await deliver()).status, 503);
  assert.deepEqual(calls, [['record_regional_subscription_charge_receipt', {
    p_brand: 'regional-qa', p_subscription: subscription.id, p_plan: subscription.plan_id,
    p_payment: payment.id, p_invoice: invoice.id, p_currency: 'USD', p_total_minor: 2099,
    p_event: 'evt_signed_sub', p_digest: digest
  }]]);
  readUnavailable = false;
  assert.equal((await deliver(originalBody, sign(originalBody), 'evt_retry')).status, 200);
  assert.equal(calls[1][1].p_digest, digest);
  assert.equal((await deliver()).status, 200);
  assert.equal(providerReads, 2);
  receiptStatus = 'receipt_conflict';
  assert.equal((await deliver()).status, 409);
  assert.equal(providerReads, 2);
});

test('dual delivery keeps legacy reconciliation separate from regional signed charge ingestion', async t => {
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture',
    RAZORPAY_KEY_SECRET: 'fixture', RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture',
    REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_PAID_CYCLE_TEST_BRAND: 'regional-qa',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'regional-fixture'
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const subscription = { id: 'sub_RegionalUSD', entity: 'subscription', plan_id: 'plan_RegionalUSD', quantity: 1 };
  const payment = { id: 'pay_RegionalUSD', entity: 'payment', invoice_id: 'inv_RegionalUSD',
    status: 'captured', currency: 'USD', amount: 2099 };
  const event = { entity: 'event', account_id: 'acc_Fixture', event: 'subscription.charged',
    payload: { subscription: { entity: subscription }, payment: { entity: payment } } };
  let stored;
  let legacyReconciliations = 0;
  let legacyQueries = 0;
  const db = {
    async rpc(name, args) {
      if (name === 'read_regional_subscription_charge_delivery') {
        assert.equal(args.p_brand, 'regional-qa');
        if (args.p_subscription !== subscription.id) return { data: 'unmatched' };
        if (args.p_total_minor !== payment.amount) return { data: 'routing_conflict' };
        return { data: stored ? 'regional_receipt_recorded' : 'await_regional_receipt' };
      }
      assert.equal(name, 'record_regional_subscription_charge_receipt');
      stored = args;
      return { data: { status: 'ready', mandate: { providerSubscriptionId: subscription.id, providerPlanId: subscription.plan_id,
        currency: 'USD', totalMinor: 2099, firstDebitAt: '2026-12-01T00:00:00Z' } } };
    },
    from(table) {
      legacyQueries++;
      if (table === 'billing_subscription_webhook_receipts') return { upsert: async () => ({ error: null }) };
      assert.equal(table, 'billing_subscriptions');
      return { select() { return this; }, eq(key, id) {
        assert.equal(key, 'provider_subscription_id');
        assert.equal(id, 'sub_LegacyINR');
        return this;
      }, async maybeSingle() { return { data: { id: 'legacy' } }; } };
    }
  };
  const billing = require('../services/subscriptionBilling.service');
  t.mock.method(billing, 'dependencies', () => ({ db, gateway: {} }));
  t.mock.method(billing, 'reconcile', async () => { legacyReconciliations++; });
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/legacy', require('../routes/billingWebhook.routes'));
  app.use('/regional', createRegionalSubscriptionWebhook({ env, connect: () => db,
    createGateway: ({ keyId }) => ({ keyId, async get() { throw new Error('fixture provider outage'); },
      async invoice() {}, async payment() {} }),
    createAdjustments: ({ keyId }) => ({ keyId, async refundsForPayment() {}, async disputesForPayment() {} })
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const deliver = (route, body, secret) => fetch(url + route, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { 'content-type': 'application/json', 'x-razorpay-event-id': 'evt_regional_charge',
      'x-razorpay-signature': createHmac('sha256', secret).update(body).digest('hex') }, body });
  const bytes = JSON.stringify(event);

  assert.equal((await deliver('/legacy', bytes, env.RAZORPAY_WEBHOOK_SECRET)).status, 503);
  assert.equal((await deliver('/regional', bytes, env.RAZORPAY_WEBHOOK_SECRET)).status, 401);
  assert.equal(stored, undefined);
  assert.equal((await deliver('/regional', bytes, env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET)).status, 503);
  assert.equal(stored.p_payment, payment.id);
  assert.equal((await deliver('/legacy', JSON.stringify(event, null, 2), env.RAZORPAY_WEBHOOK_SECRET)).status, 200);
  const conflicting = JSON.stringify({ ...event, payload: { ...event.payload, payment: { entity: { ...payment, amount: 2098 } } } });
  assert.equal((await deliver('/legacy', conflicting, env.RAZORPAY_WEBHOOK_SECRET)).status, 503);
  assert.equal(legacyQueries, 0);
  assert.equal(legacyReconciliations, 0);

  const legacy = JSON.stringify({ ...event, payload: { ...event.payload,
    subscription: { entity: { ...subscription, id: 'sub_LegacyINR' } } } });
  assert.equal((await deliver('/legacy', legacy, env.RAZORPAY_WEBHOOK_SECRET)).status, 200);
  assert.equal(legacyReconciliations, 1);
});

test('regional renewal requires isolated signed scope and retries through the same durable receipt', async t => {
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture',
    RAZORPAY_KEY_SECRET: 'fixture', RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture',
    REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_PAID_CYCLE_TEST_BRAND: 'regional-qa',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'regional-fixture', REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED: 'true',
    REGIONAL_RENEWAL_EVIDENCE_TEST_ENABLED: 'true', REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND: 'regional-qa'
  };
  const paidThrough = Math.floor(Date.now() / 1000) - 60;
  const start = paidThrough - 30 * 86400;
  const subscription = { id: 'sub_RegionalRenewal', entity: 'subscription', plan_id: 'plan_RegionalRenewal',
    start_at: start, quantity: 1, status: 'pending' };
  const event = { entity: 'event', account_id: 'acc_Fixture', event: 'subscription.pending', created_at: paidThrough + 1,
    payload: { subscription: { entity: subscription } } };
  const invoice = { id: 'inv_RegionalUnpaid', subscription_id: subscription.id, status: 'issued', currency: 'USD', amount: 2099,
    amount_paid: 0, amount_due: 2099, billing_start: paidThrough, billing_end: paidThrough + 30 * 86400 };
  const originalBody = JSON.stringify(event, null, 2);
  const digest = createHash('sha256').update(originalBody).digest('hex');
  const calls = [];
  let receiptStatus = 'ready';
  let providerUnavailable = true;
  let exactMandate = true;
  let completeHistory = true;
  let providerReads = 0;
  let mandateCurrency = 'USD';
  let providerStatus = 'pending';
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/regional', createRegionalSubscriptionWebhook({ env,
    connect: () => ({ async rpc(name, args) {
      calls.push([name, args]);
      if (name === 'record_regional_renewal_receipt') {
        return { data: { status: receiptStatus, mandate: {
          providerSubscriptionId: subscription.id, providerPlanId: subscription.plan_id, currency: mandateCurrency,
          totalMinor: mandateCurrency === 'INR' ? 99900 : 2099,
          firstDebitAt: new Date(start * 1000).toISOString(), paidThrough: new Date(paidThrough * 1000).toISOString()
        } } };
      }
      assert.equal(name, 'record_verified_regional_renewal_observation');
      receiptStatus = 'complete';
      return { data: 'recorded' };
    } }),
    createGateway({ keyId }) {
      providerReads++;
      assert.equal(calls.at(-1)[0], 'record_regional_renewal_receipt');
      return { keyId, async get() {
        if (providerUnavailable) throw new Error('Test Mode read unavailable');
        return { ...subscription, status: providerStatus,
          notes: { teviq_workspace_id: exactMandate ? env.REGIONAL_PAID_CYCLE_TEST_BRAND : 'foreign' } };
      }, async invoices() { return { complete: completeHistory, items: [invoice] }; } };
    },
    createAdjustments() { assert.fail('Lifecycle verification does not read payment adjustments'); }
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const sign = (body, secret = env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET) =>
    createHmac('sha256', secret).update(body).digest('hex');
  const deliver = (body = originalBody, signature = sign(body), eventId = 'evt_Renewal') =>
    fetch(`http://127.0.0.1:${server.address().port}/regional`, {
      method: 'POST', body, signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json',
        'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId }
    });

  env.REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED = 'false';
  assert.equal((await deliver()).status, 404);
  env.REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED = 'true';
  env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND = 'foreign';
  assert.equal((await deliver()).status, 404);
  env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND = 'regional-qa';
  assert.equal((await deliver(originalBody, sign(originalBody, env.RAZORPAY_WEBHOOK_SECRET))).status, 401);
  assert.equal((await deliver(originalBody, sign(JSON.stringify(event)))).status, 401);
  assert.equal((await deliver(JSON.stringify({ ...event, account_id: 'acc_Foreign' }))).status, 403);
  assert.equal((await deliver(JSON.stringify({ ...event, event: 'subscription.halted' }))).status, 400);
  assert.equal((await deliver(originalBody, sign(originalBody), '')).status, 400);
  assert.deepEqual(calls, []);

  assert.equal((await deliver()).status, 503);
  assert.deepEqual(calls[0], ['record_regional_renewal_receipt', {
    p_brand: 'regional-qa', p_subscription: subscription.id, p_plan: subscription.plan_id,
    p_first_debit: new Date(start * 1000).toISOString(), p_kind: event.event, p_status: 'pending',
    p_at: new Date(event.created_at * 1000).toISOString(), p_event: 'evt_Renewal', p_digest: digest
  }]);
  providerUnavailable = false;
  exactMandate = false;
  assert.equal((await deliver()).status, 503);
  exactMandate = true;
  completeHistory = false;
  assert.equal((await deliver()).status, 503);
  assert.equal(calls.length, 3);
  completeHistory = true;
  assert.equal((await deliver(originalBody, sign(originalBody), 'evt_ChangedTransportId')).status, 200);
  assert.equal(calls[3][1].p_digest, digest);
  assert.deepEqual(calls[4], ['record_verified_regional_renewal_observation', {
    p_brand: 'regional-qa', p_subscription: subscription.id, p_status: 'pending', p_at: new Date(event.created_at * 1000).toISOString(),
    p_digest: digest, p_invoice: invoice.id, p_currency: 'USD', p_total_minor: 2099,
    p_cycle_start: new Date(paidThrough * 1000).toISOString()
  }]);
  assert.equal((await deliver()).status, 200);
  receiptStatus = 'receipt_conflict';
  assert.equal((await deliver()).status, 409);
  receiptStatus = 'await_cycle';
  assert.equal((await deliver()).status, 503);
  receiptStatus = 'unmatched';
  assert.equal((await deliver()).status, 200);
  assert.equal(providerReads, 4);

  const inrWorkspace = 'teviq-billing-qa-7c1dd417ec11';
  Object.assign(env, {
    BILLING_TEST_ENABLED: 'false', WORKSPACE_TEAM_STAGING_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true', REGIONAL_CREDIT_CONTRACT_TEST_BRAND: inrWorkspace,
    REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT: 'acc_Fixture', REGIONAL_PAID_CYCLE_TEST_BRAND: inrWorkspace,
    REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND: inrWorkspace, REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED: 'false'
  });
  providerStatus = 'cancelled';
  const cancellation = JSON.stringify({ ...event, event: 'subscription.cancelled',
    payload: { subscription: { entity: { ...subscription, status: providerStatus } } } });
  const priorCalls = calls.length;
  assert.equal((await deliver(cancellation)).status, 404);
  env.REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED = 'true';
  env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND = 'foreign';
  assert.equal((await deliver(cancellation)).status, 404);
  env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND = inrWorkspace;
  assert.equal((await deliver(cancellation, sign(cancellation, env.RAZORPAY_WEBHOOK_SECRET))).status, 401);
  assert.equal(calls.length, priorCalls);

  receiptStatus = 'ready';
  assert.equal((await deliver(cancellation)).status, 403);
  assert.equal(providerReads, 4);
  mandateCurrency = 'INR';
  assert.equal((await deliver(cancellation)).status, 200);
  assert.equal((await deliver(cancellation)).status, 200);
  assert.equal(providerReads, 5);
  assert.deepEqual(calls.at(-2), ['record_verified_regional_renewal_observation', {
    p_brand: inrWorkspace, p_subscription: subscription.id, p_status: 'cancelled',
    p_at: new Date(event.created_at * 1000).toISOString(), p_digest: createHash('sha256').update(cancellation).digest('hex'),
    p_invoice: null, p_currency: null, p_total_minor: null, p_cycle_start: null
  }]);
});

test('regional renewal dual delivery isolates legacy reconciliation in either delivery order', async t => {
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture',
    RAZORPAY_KEY_SECRET: 'fixture', RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture',
    REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_PAID_CYCLE_TEST_BRAND: 'regional-qa',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'regional-fixture', REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED: 'true',
    REGIONAL_RENEWAL_EVIDENCE_TEST_ENABLED: 'true', REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND: 'regional-qa'
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const id = 'sub_DualRenewal';
  const createdAt = Math.floor(Date.now() / 1000) - 60;
  const event = { entity: 'event', account_id: 'acc_Fixture', event: 'subscription.pending', created_at: createdAt,
    payload: { subscription: { entity: { entity: 'subscription', id, plan_id: 'plan_DualRenewal', quantity: 1,
      start_at: createdAt - 30 * 86400, status: 'pending' } } } };
  const receipts = new Set();
  let legacyReads = 0;
  let legacyWrites = 0;
  let legacyReconciliations = 0;
  const billing = require('../services/subscriptionBilling.service');
  const db = {
    async rpc(name, args) {
      assert.equal(args.p_brand, 'regional-qa');
      if (name === 'record_regional_renewal_receipt') {
        receipts.add(args.p_digest);
        return { data: { status: 'await_cycle' } };
      }
      assert.equal(name, 'read_regional_renewal_delivery');
      if (args.p_subscription !== id) return { data: 'unmatched' };
      if (!args.p_digest || args.p_plan !== event.payload.subscription.entity.plan_id) return { data: 'routing_conflict' };
      return { data: receipts.has(args.p_digest) ? 'regional_receipt_recorded' : 'await_regional_receipt' };
    },
    from(table) {
      if (table === 'billing_subscription_webhook_receipts') return { async upsert() {
        legacyWrites++;
        return { error: null };
      } };
      legacyReads++;
      assert.equal(table, 'billing_subscriptions');
      return { select() { return this; }, eq(key, value) {
        assert.equal(key, 'provider_subscription_id');
        assert.equal(value, 'sub_UnrelatedLegacy');
        return this;
      }, async maybeSingle() { return { data: { id: 'legacy-subscription' } }; } };
    }
  };
  t.mock.method(billing, 'dependencies', () => ({ db }));
  t.mock.method(billing, 'reconcile', async () => { legacyReconciliations++; });
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/legacy', require('../routes/billingWebhook.routes'));
  app.use('/regional', createRegionalSubscriptionWebhook({ env, connect: () => db,
    createGateway() { assert.fail('No provider call is allowed while the regional cycle is unavailable'); } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const deliver = (route, body, eventId = 'evt_DualLifecycle', secret = route === '/regional'
    ? env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET : env.RAZORPAY_WEBHOOK_SECRET) =>
    fetch(url + route, { method: 'POST', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json',
      'x-razorpay-event-id': eventId, 'x-razorpay-signature': createHmac('sha256', secret).update(body).digest('hex') }, body });
  const bytes = JSON.stringify(event, null, 2);
  assert.equal((await deliver('/legacy', bytes)).status, 503);
  assert.equal((await deliver('/legacy', bytes, 'evt_RetryBefore')).status, 503);
  assert.equal((await deliver('/regional', bytes, 'evt_WrongSecret', env.RAZORPAY_WEBHOOK_SECRET)).status, 401);
  assert.equal(receipts.size, 0);
  assert.equal((await deliver('/regional', bytes)).status, 503);
  assert.equal((await deliver('/legacy', bytes, 'evt_DifferentHeader')).status, 200);
  assert.equal((await deliver('/legacy', bytes, 'evt_Replayed')).status, 200);
  assert.equal((await deliver('/legacy', JSON.stringify(event))).status, 503);
  assert.equal((await deliver('/legacy', JSON.stringify({ ...event, account_id: 'acc_Other' }))).status, 503);

  const nextBytes = JSON.stringify({ ...event, event: 'subscription.halted', payload: {
    subscription: { entity: { ...event.payload.subscription.entity, status: 'halted' } }
  } });
  assert.equal((await deliver('/regional', nextBytes, 'evt_Halted')).status, 503);
  assert.equal((await deliver('/legacy', nextBytes, 'evt_HaltedLegacy')).status, 200);
  assert.equal((await deliver('/legacy', nextBytes, 'evt_HaltedLegacyRetry')).status, 200);
  assert.equal(receipts.size, 2);
  assert.deepEqual([legacyReads, legacyWrites, legacyReconciliations], [0, 0, 0]);

  const legacyBytes = JSON.stringify({ ...event, payload: { subscription: {
    entity: { ...event.payload.subscription.entity, id: 'sub_UnrelatedLegacy' }
  } } });
  assert.equal((await deliver('/legacy', legacyBytes)).status, 200);
  assert.deepEqual([legacyReads, legacyWrites, legacyReconciliations], [1, 1, 1]);
});

test('INR webhook and reviewed provisioning use their own disabled-by-default QA scope', () => {
  const { regionalSubscriptionWebhookConfig } = require('../services/regionalSubscriptionWebhookEvidence.service');
  const { isRegionalMandateProvisioningTarget } = require('../services/regionalMandateProvisioning.service');
  const brand = 'teviq-billing-qa-5b5960340dba';
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'false', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    WORKSPACE_TEAM_STAGING_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true', REGIONAL_CREDIT_CONTRACT_TEST_BRAND: brand,
    RAZORPAY_KEY_ID: 'rzp_test_Fixture', RAZORPAY_KEY_SECRET: 'fixture', RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture',
    REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT: 'acc_Fixture',
    REGIONAL_PAID_CYCLE_TEST_BRAND: brand, REGIONAL_MANDATE_PROVISIONING_TEST_BRAND: brand,
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'regional-fixture'
  };
  assert.equal(regionalSubscriptionWebhookConfig(env), null);
  assert.equal(isRegionalMandateProvisioningTarget(brand, env), false);
  Object.assign(env, {
    REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED: 'true',
    REGIONAL_MANDATE_PROVISIONING_TEST_ENABLED: 'true'
  });
  assert.equal(regionalSubscriptionWebhookConfig(env)?.scopedInr, true);
  assert.equal(isRegionalMandateProvisioningTarget(brand, env), true);
  assert.equal(isRegionalMandateProvisioningTarget('neighbor', { ...env, REGIONAL_MANDATE_PROVISIONING_TEST_BRAND: 'neighbor' }), false);
  for (const overrides of [
    { NODE_ENV: 'production' }, { REGIONAL_PAID_CYCLE_TEST_BRAND: 'neighbor' },
    { REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT: 'acc_Other' },
    { REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: env.RAZORPAY_WEBHOOK_SECRET }
  ]) assert.equal(regionalSubscriptionWebhookConfig({ ...env, ...overrides }), null);
});
