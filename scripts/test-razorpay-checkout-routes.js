const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { plans } = require('../services/billingCatalog.service');
const metadataPath = require.resolve('../services/clerkMetadata.service');
require(metadataPath);
Object.assign(require.cache[metadataPath].exports, {
  getUserPublicMetadata: async () => ({ role: 'teviq_admin', brandId: 'pilot-brand' })
});
const { createCheckoutRouter } = require('../routes/checkout.routes');

const secret = 'synthetic_route_secret';
const ownerUserId = 'user_checkout_test';
let storedOrder = null;
let activated = false;
let gatewayCreates = 0;
let gatewayVerifications = 0;

function filteredOrder(filters) {
  if (!storedOrder) return null;
  return filters.every(([column, value]) => storedOrder[column] === value) ? storedOrder : null;
}

function orderQuery() {
  const filters = [];
  const query = {
    select() { return query; },
    eq(column, value) { filters.push([column, value]); return query; },
    async maybeSingle() { return { data: filteredOrder(filters), error: null }; }
  };
  return query;
}

const db = {
  from(table) {
    assert.equal(table, 'billing_orders');
    const query = orderQuery();
    query.insert = async (row) => {
      storedOrder = { ...row, status: 'pending' };
      return { error: null };
    };
    return query;
  },
  async rpc(name, values) {
    assert.equal(name, 'activate_billing_order');
    assert.equal(values.p_order_id, storedOrder.id);
    assert.equal(values.p_amount, storedOrder.amount_paise);
    assert.equal(values.p_currency, storedOrder.currency);
    activated = true;
    storedOrder.status = 'activated';
    return { data: 'activated', error: null };
  }
};

const gateway = {
  keyId: 'rzp_test_synthetic123',
  async createOrder(options) {
    gatewayCreates++;
    return { id: 'order_route123', amount: options.amount, currency: options.currency };
  },
  verifySignature({ orderId, paymentId, signature }) {
    gatewayVerifications++;
    const expected = crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
    return signature === expected;
  },
  async fetchPayment(paymentId) {
    return {
      id: paymentId,
      order_id: storedOrder.provider_order_id,
      status: 'captured',
      amount: storedOrder.amount_paise,
      currency: storedOrder.currency,
      amount_refunded: 0
    };
  }
};

(async () => {
  const app = express();
  app.use(express.json());
  let workspaceRole = 'owner';
  app.post('/rest/v1/rpc/workspace_team_role', (req, res) => {
    assert.equal(req.body.p_user_id, ownerUserId);
    res.json(req.body.p_brand_id === 'pilot-brand' ? workspaceRole : null);
  });
  app.use((req, res, next) => {
    req.auth = { userId: ownerUserId, sessionType: 'clerk' };
    next();
  });
  app.use('/api', createCheckoutRouter({ getDb: () => db, getGateway: () => gateway,
    authenticate: (req, res, next) => next() }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const plan = plans[0];
  const post = (path, body) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });

  try {
    let response = await post('/create-order', {
      brandId: 'pilot-brand', planId: plan.id, amount: 99, currency: 'INR'
    });
    assert.equal(response.status, 400);

    response = await post('/create-order', {
      brandId: 'pilot-brand', planId: plan.id, amount: plan.amount_paise + 1, currency: 'INR'
    });
    assert.equal(response.status, 400);

    response = await post('/create-order', {
      brandId: 'pilot-brand', planId: plan.id, amount: plan.amount_paise, currency: 'INR'
    });
    assert.equal(response.status, 201);
    assert.equal((await response.json()).order_id, 'order_route123');
    assert.equal(storedOrder.owner_user_id, ownerUserId);

    const paymentId = 'pay_route123';
    response = await post('/verify-payment', {
      brandId: 'pilot-brand', razorpay_order_id: storedOrder.provider_order_id,
      razorpay_payment_id: paymentId, razorpay_signature: '0'.repeat(64)
    });
    assert.equal(response.status, 400);
    assert.equal(activated, false);

    const signature = crypto.createHmac('sha256', secret)
      .update(`${storedOrder.provider_order_id}|${paymentId}`).digest('hex');
    response = await post('/verify-payment', {
      brandId: 'pilot-brand', razorpay_order_id: storedOrder.provider_order_id,
      razorpay_payment_id: paymentId, razorpay_signature: signature
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).success, true);
    assert.equal(activated, true);

    process.env.BILLING_TEST_ENABLED = 'true';
    process.env.NODE_ENV = 'test';
    response = await post('/create-order', {
      brandId: 'pilot-brand', planId: plan.id, amount: plan.amount_paise, currency: 'INR'
    });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).error, 'subscription_checkout_required');
    response = await post('/verify-payment', {
      brandId: 'pilot-brand', razorpay_order_id: storedOrder.provider_order_id,
      razorpay_payment_id: paymentId, razorpay_signature: signature
    });
    assert.equal(response.status, 200);
    process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
    process.env.SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-key';
    process.env.BILLING_TEST_ENABLED = 'false';
    const orderInput = { brandId: 'pilot-brand', planId: plan.id, amount: plan.amount_paise, currency: 'INR' };
    const verifyInput = { brandId: 'pilot-brand', razorpay_order_id: storedOrder.provider_order_id,
      razorpay_payment_id: paymentId, razorpay_signature: signature };
    const preTeamCreates = gatewayCreates;
    const preTeamVerifications = gatewayVerifications;
    assert.equal((await post('/create-order', orderInput)).status, 410);
    assert.equal(gatewayCreates, preTeamCreates);
    for (const role of ['admin', 'manager', 'agent', 'viewer', null]) {
      workspaceRole = role;
      assert.equal((await post('/verify-payment', verifyInput)).status, 403);
    }
    workspaceRole = 'owner';
    assert.equal((await post('/verify-payment', { ...verifyInput, brandId: 'foreign' })).status, 403);
    assert.equal(gatewayVerifications, preTeamVerifications);
    assert.equal((await post('/verify-payment', verifyInput)).status, 200);
    assert.equal(gatewayVerifications, preTeamVerifications + 1);
    delete process.env.WORKSPACE_TEAM_STAGING_ENABLED;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.BILLING_TEST_ENABLED;
    delete process.env.NODE_ENV;
    console.log('PASS verified checkout, current Team owner scope, tenant denial and legacy creation blocked in Team mode');

    const offerId = 'credit-subscription-inr-v1';
    const offerUrl = `${base}/checkout-plans?offer=${offerId}`;
    const isolated = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
    const snapshots = [gatewayCreates, gatewayVerifications];
    assert.equal((await fetch(offerUrl)).status, 503);
    Object.assign(process.env, {
      NODE_ENV: 'staging', SUPABASE_URL: isolated, ISOLATED_TEST_SUPABASE_URL: isolated,
      PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', BILLING_TEST_ENABLED: 'true',
      WORKSPACE_TEAM_STAGING_ENABLED: 'true', AI_TRIAL_METERING_ENABLED: 'true',
      AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true',
      CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', CREDIT_SUBSCRIPTION_TEST_ENABLED: 'true',
      CREDIT_SUBSCRIPTION_TEST_BRAND: 'pilot-brand', CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS: '27',
      RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'fixture',
      RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ [offerId]: 'plan_Credit' })
    });
    response = await fetch(offerUrl);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), { offer: { version: offerId, name: 'Teviq',
      amountMinor: 99900, currency: 'INR', interval: 'month', monthlyCredits: 1000,
      channels: ['widget', 'whatsapp', 'instagram'], trialDays: 3,
      trial: { requiresAutopay: true, accessHours: 72, authorizationWindowHours: 6, firstChargeAfterSetupHours: 78 }
    } });
    assert.equal((await fetch(`${offerUrl}&offer=${offerId}`)).status, 404);
    const publicCatalog = await (await fetch(`${base}/checkout-plans`)).json();
    assert.deepEqual(publicCatalog.plans, plans.map(({ id, name, amount_paise, currency, duration_days, features, included_tokens_per_paid_cycle }) => ({
      id, name, amount_paise, currency, duration_days, features, includedCredits: included_tokens_per_paid_cycle / 1000
    })));
    assert.ok(publicCatalog.plans.every(plan => !('max_calls_per_day' in plan) && !('max_tokens_per_day' in plan)));
    const regionalPreview = 'regional-credit-preview-v1';
    const regionalUrl = `${base}/checkout-plans?offer=${regionalPreview}`;
    delete process.env.REGIONAL_CREDIT_OFFER_PREVIEW_TEST_ENABLED;
    assert.equal((await fetch(regionalUrl)).status, 503);
    process.env.REGIONAL_CREDIT_OFFER_PREVIEW_TEST_ENABLED = 'true';
    process.env.CREDIT_SUBSCRIPTION_TEST_ENABLED = 'false';
    response = await fetch(`${regionalUrl}&currency=XXX&workspace=unknown`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const trial = { requiresAutopay: true, authorizationWindowHours: 6, maximumAccessHours: 72 };
    const common = { name: 'Teviq', interval: 'month', monthlyCredits: 1000, channels: ['widget', 'whatsapp', 'instagram'] };
    assert.deepEqual(await response.json(), {
      preview: regionalPreview, checkoutAvailable: false,
      offers: [
        { ...common, market: 'india', version: 'credit-subscription-inr-v2', amountMinor: 99900, currency: 'INR',
          trial: { ...trial, minimumAccessHours: 66, firstChargeAfterSetupHours: 72 },
          recharge: { version: 'credit-recharge-inr-v2', priceQuantity: 1000, amountMinor: 20000 } },
        { ...common, market: 'international', version: 'credit-subscription-usd-v1', amountMinor: 1999, currency: 'USD',
          trial: { ...trial, minimumAccessHours: 72, firstChargeAfterSetupHours: 78 },
          recharge: { version: 'credit-recharge-usd-v1', priceQuantity: 1000, amountMinor: 399 } }
      ]
    });
    assert.equal((await fetch(offerUrl)).status, 503);
    assert.equal((await fetch(`${regionalUrl}&offer=${regionalPreview}`)).status, 404);
    process.env.CREDIT_BILLING_OFFER_TEST_ENABLED = 'false';
    assert.equal((await fetch(regionalUrl)).status, 503);
    process.env.CREDIT_BILLING_OFFER_TEST_ENABLED = 'true';
    process.env.SUPABASE_URL = process.env.PRODUCTION_SUPABASE_URL;
    assert.equal((await fetch(regionalUrl)).status, 503);
    process.env.SUPABASE_URL = isolated;
    process.env.NODE_ENV = 'production';
    assert.equal((await fetch(offerUrl)).status, 503);
    assert.equal((await fetch(regionalUrl)).status, 503);
    assert.deepEqual([gatewayCreates, gatewayVerifications], snapshots);
    console.log('PASS public preview only shows general credit offer terms in isolated staging');
    console.log('PASS regional Point 7 pricing preview ignores client hints and cannot start checkout');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
