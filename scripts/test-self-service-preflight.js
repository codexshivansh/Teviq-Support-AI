const assert = require('node:assert/strict');
const { checkTestRelease, checkTestSchema, checkTestPlans, checkHostedBackend, checkHostedWidget, checkHostedWebhook,
  checkUpgradeWebhookEvents } = require('./preflight-self-service-test');

const valid = {
  NODE_ENV: 'test', BILLING_TEST_ENABLED: 'true', AI_TRIAL_METERING_ENABLED: 'true', ENABLE_DEMO_LOGIN: 'false',
  RAZORPAY_KEY_ID: 'rzp_test_fixture', RAZORPAY_KEY_SECRET: 'synthetic', RAZORPAY_WEBHOOK_SECRET: 'synthetic',
  CLERK_SECRET_KEY: 'sk_test_fixture', SUPABASE_SERVICE_ROLE_KEY: 'synthetic', INTERNAL_CRON_SECRET: 'synthetic',
  SUPABASE_URL: 'https://test-project.supabase.co', ISOLATED_TEST_SUPABASE_URL: 'https://test-project.supabase.co',
  PRODUCTION_SUPABASE_URL: 'https://production-project.supabase.co',
  ISOLATED_TEST_BACKEND_URL: 'https://test-api.example.com', ISOLATED_TEST_DASHBOARD_URL: 'https://test-dashboard.example.com',
  ISOLATED_TEST_SITE_URL: 'https://test-site.example.com',
  ALLOWED_ORIGINS: 'https://test-dashboard.example.com,https://test-site.example.com',
  RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ 'starter-test-v1': 'plan_synthetic1', 'standard-test-v1': 'plan_synthetic2', 'growth-test-v1': 'plan_synthetic3' })
};

(async () => {
  assert.deepEqual(checkTestRelease(valid), []);
  assert.ok(checkTestRelease({ ...valid, SUPABASE_URL: valid.PRODUCTION_SUPABASE_URL }).some(item => item.includes('Supabase')));
  assert.ok(checkTestRelease({ ...valid,
    SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co',
    ISOLATED_TEST_SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co'
  }).some(item => item.includes('Supabase')), 'known production database must be rejected even if the declared production URL is wrong');
  assert.ok(checkTestRelease({ ...valid, RAZORPAY_KEY_ID: 'rzp_live_fixture' }).some(item => item.includes('Razorpay')));
  assert.ok(checkTestRelease({ ...valid, NODE_ENV: 'production' }).some(item => item.includes('NODE_ENV')));
  assert.ok(checkTestRelease({ ...valid, ALLOWED_ORIGINS: '' }).some(item => item.includes('ALLOWED_ORIGINS')));
  for (const [key, liveOrigin] of [
    ['ISOLATED_TEST_BACKEND_URL', 'https://teviq-support-ai-backend.onrender.com'],
    ['ISOLATED_TEST_DASHBOARD_URL', 'https://dashboard.teviq.in'],
    ['ISOLATED_TEST_SITE_URL', 'https://www.teviq.in']
  ]) {
    assert.ok(checkTestRelease({ ...valid, [key]: liveOrigin }).some(item => item.includes('production service')));
  }
  assert.ok(checkTestRelease({ ...valid, RAZORPAY_TEST_PLAN_IDS: '{}' }).some(item => item.includes('catalog plans')));
  assert.ok(checkTestRelease({ ...valid, CLERK_SECRET_KEY: 'sk_live_fixture' }).some(item => item.includes('Clerk')));
  assert.ok(checkTestRelease({ ...valid, ALLOWED_ORIGINS: valid.ALLOWED_ORIGINS + ',https://dashboard.teviq.in' })
    .some(item => item.includes('must exclude')));
  const health = { ok: true, service: 'teviq-support-ai-backend', environment: 'test' };
  const response = (body, allowed = valid.ISOLATED_TEST_DASHBOARD_URL) =>
    new Response(JSON.stringify(body), { headers: { 'access-control-allow-origin': allowed } });
  assert.deepEqual(await checkHostedBackend(valid, async (url, options) => {
    assert.equal(url.href, valid.ISOLATED_TEST_BACKEND_URL + '/health');
    assert.equal(options.redirect, 'error');
    return response(health);
  }), []);
  assert.ok((await checkHostedBackend(valid, async () => response({ ...health, environment: 'production' })))
    .some(item => item.includes('test service')));
  assert.ok((await checkHostedBackend(valid, async () => response(health, '*')))
    .some(item => item.includes('dashboard origin')));
  assert.deepEqual(await checkHostedWidget(valid, async (url, options) => {
    assert.equal(url.href, valid.ISOLATED_TEST_SITE_URL + '/widget-v1.4.0.js');
    assert.equal(options.method, 'HEAD');
    assert.equal(options.redirect, 'error');
    return new Response(null, { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
  }), []);
  assert.ok((await checkHostedWidget(valid, async () => new Response(null, {
    headers: { 'content-type': 'text/html' }
  }))).some(item => item.includes('as JavaScript')), 'a site fallback page is not a widget asset');
  const { verifyWebhookSignature } = require('../services/billingVerification.service');
  assert.deepEqual(await checkHostedWebhook(valid, async (url, options) => {
    assert.equal(url.pathname, '/api/billing-webhook');
    assert.deepEqual(JSON.parse(options.body), { event: 'teviq_preflight' });
    const signed = verifyWebhookSignature(Buffer.from(options.body), options.headers['x-razorpay-signature'], valid.RAZORPAY_WEBHOOK_SECRET);
    return new Response(null, { status: signed ? 200 : 401 });
  }), []);
  assert.ok((await checkHostedWebhook(valid, async () => new Response(null, { status: 200 })))
    .some(item => item.includes('unsigned event')));
  const upgradeEnv = { ...valid, BILLING_TEST_PAID_UPGRADE_ENABLED: 'true' };
  const upgradeEvents = Object.fromEntries([
    'subscription.authenticated', 'payment_link.paid', 'payment_link.partially_paid', 'payment_link.cancelled', 'payment_link.expired',
    'refund.processed', 'payment.dispute.created', 'payment.dispute.under_review', 'payment.dispute.action_required',
    'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed'
  ].map(event => [event, true]));
  const hook = { url: valid.ISOLATED_TEST_BACKEND_URL + '/api/billing-webhook', active: true, secret_exists: true, events: upgradeEvents };
  const gateway = (...items) => ({ listWebhooks: async () => ({ count: items.length, items }) });
  assert.deepEqual(await checkUpgradeWebhookEvents(valid), []);
  assert.deepEqual(await checkUpgradeWebhookEvents(upgradeEnv, gateway(hook)), []);
  for (const hooks of [[{ ...hook, active: false }], [{ ...hook, secret_exists: false }], [{ ...hook, url: 'https://other.example' }], [hook, hook]]) {
    assert.match((await checkUpgradeWebhookEvents(upgradeEnv, gateway(...hooks)))[0], /one active, signed/);
  }
  assert.match((await checkUpgradeWebhookEvents(upgradeEnv, { listWebhooks: async () => ({ count: 2, items: [hook] }) }))[0],
    /list is incomplete/);
  const missingEvent = { ...hook, events: { ...upgradeEvents, 'payment_link.paid': false } };
  assert.deepEqual(await checkUpgradeWebhookEvents(upgradeEnv, gateway(missingEvent)),
    ['Razorpay Test Mode billing webhook is missing payment_link.paid']);
  assert.match((await checkUpgradeWebhookEvents({ ...upgradeEnv, RAZORPAY_KEY_ID: 'rzp_live_fixture' }))[0], /test key/);
  assert.deepEqual(await checkUpgradeWebhookEvents(upgradeEnv, { listWebhooks: async () => { throw new Error('private'); } }),
    ['Razorpay Test Mode webhook subscriptions could not be verified']);
  const seen = [];
  const db = { from(table) { seen.push(table); return { select() { return this; }, limit() { return Promise.resolve({ error: table === 'billing_issue_actions' ? new Error('missing') : null }); } }; } };
  assert.deepEqual(await checkTestSchema(db), ['Isolated database is missing billing_issue_actions or required columns']);
  assert.ok(seen.includes('billing_subscriptions'));
  const configured = JSON.parse(valid.RAZORPAY_TEST_PLAN_IDS);
  const providerPlans = Object.fromEntries([
    ['starter-test-v1', 99900], ['standard-test-v1', 249900], ['growth-test-v1', 319900]
  ].map(([id, amount]) => [configured[id], { id: configured[id], period: 'monthly', interval: 1, item: { amount, currency: 'INR' } }]));
  assert.deepEqual(await checkTestPlans(valid, { plan: async id => providerPlans[id] }), []);
  assert.ok((await checkTestPlans(valid, { plan: async id => ({ ...providerPlans[id], item: { amount: 1, currency: 'INR' } }) })).every(item => item.includes('does not match')));
  assert.ok((await checkTestPlans(valid, { plan: async () => { throw new Error('provider secret'); } })).every(item => !item.includes('secret')));
  console.log('PASS isolated self-service test configuration and database schema checks fail closed');
})().catch(error => { console.error(error); process.exitCode = 1; });
