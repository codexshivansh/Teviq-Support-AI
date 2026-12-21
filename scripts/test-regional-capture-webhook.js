const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const { createRegionalCaptureWebhook } = require('../routes/regionalCaptureWebhook.routes');

test('regional capture ingress authenticates exact raw bytes and accepts scoped signed events only', async t => {
  const supabase = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const env = {
    NODE_ENV: 'staging', SUPABASE_URL: supabase, ISOLATED_TEST_SUPABASE_URL: supabase,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture',
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_BRAND: 'regional-qa',
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT: 'acc_Fixture', REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET: 'webhook-fixture',
    RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture'
  };
  const calls = [];
  let result = { data: 'recorded' };
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/regional', createRegionalCaptureWebhook({ env, connect(url, key) {
    assert.equal(url, supabase);
    assert.equal(key, 'fixture');
    return { async rpc(name, args) { calls.push([name, args]); return result; } };
  } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/regional`;
  const payment = { id: 'pay_Fixture', entity: 'payment', status: 'captured', captured: true,
    order_id: 'order_Fixture', currency: 'USD', amount: 500 };
  const event = { entity: 'event', account_id: 'acc_Fixture', event: 'payment.captured',
    payload: { payment: { entity: payment } } };
  const body = JSON.stringify(event, null, 2);
  const sign = bytes => createHmac('sha256', env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET).update(bytes).digest('hex');
  const deliver = (bytes = body, signature = sign(bytes), id = 'evt_capture') => fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': id },
    body: bytes, signal: AbortSignal.timeout(5000)
  });

  for (const mode of ['production', 'test']) {
    env.NODE_ENV = mode;
    assert.equal((await deliver()).status, 404);
  }
  env.NODE_ENV = 'staging';
  env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED = 'false';
  assert.equal((await deliver()).status, 404);
  env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED = 'true';
  assert.equal((await deliver(body, '')).status, 401);
  assert.equal((await deliver(body, sign(JSON.stringify(event)))).status, 401);
  assert.equal((await deliver(JSON.stringify({ ...event, account_id: 'acc_Other' }))).status, 403);
  assert.equal((await deliver(JSON.stringify({ ...event, event: 'payment.authorized' }))).status, 200);
  assert.equal((await deliver(body, sign(body), '')).status, 400);
  assert.deepEqual(calls, []);

  assert.equal((await deliver()).status, 200);
  assert.deepEqual(calls, [['record_verified_regional_prepaid_capture', {
    p_brand: 'regional-qa', p_order: payment.order_id, p_payment: payment.id, p_currency: 'USD',
    p_total_minor: 500, p_event: 'evt_capture', p_body_digest: createHash('sha256').update(body).digest('hex')
  }]]);
  result = { data: 'already_recorded' };
  assert.equal((await deliver(body, sign(body), 'evt_changed_header')).status, 200);
  assert.equal(calls[0][1].p_body_digest, calls[1][1].p_body_digest);
  result = { data: 'unmatched' };
  assert.equal((await deliver()).status, 200);
  result = { data: 'capture_conflict' };
  assert.equal((await deliver()).status, 409);
  result = { error: new Error('isolated fixture failure') };
  assert.equal((await deliver()).status, 503);
});
