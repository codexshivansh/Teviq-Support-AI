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
  const reads = [];
  let paymentRead;
  let result = { data: 'recorded' };
  const app = express();
  app.use(express.json({ verify: (req, res, bytes) => { req.rawBody = Buffer.from(bytes); } }));
  app.use('/regional', createRegionalCaptureWebhook({ env, createGateway({ keyId }) {
    assert.equal(keyId, env.RAZORPAY_KEY_ID);
    return { async payment(id) { reads.push(id); return paymentRead; } };
  }, connect(url, key) {
    assert.equal(url, supabase);
    assert.equal(key, 'fixture');
    return { async rpc(name, args) { calls.push([name, args]); return result; } };
  } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/regional`;
  const payment = { id: 'pay_Fixture', entity: 'payment', status: 'captured', captured: true,
    order_id: 'order_Fixture', currency: 'USD', amount: 500, created_at: 1800000000 };
  const event = { created_at: 1800000030, entity: 'event', account_id: 'acc_Fixture', event: 'payment.captured',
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
    p_total_minor: 500, p_event: 'evt_capture', p_payment_created_epoch: payment.created_at,
    p_event_created_epoch: event.created_at, p_body_digest: createHash('sha256').update(body).digest('hex')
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

  const refund = { entity: 'refund', id: 'rfnd_Fixture', payment_id: payment.id, amount: 200 };
  const refundBody = JSON.stringify({ ...event, event: 'refund.created', payload: { refund: { entity: refund } } });
  const dispute = { entity: 'dispute', id: 'disp_Fixture', payment_id: payment.id, amount: 500, currency: 'USD' };
  const disputeBody = JSON.stringify({ ...event, event: 'payment.dispute.lost', payload: { dispute: { entity: dispute } } });
  assert.equal((await deliver(refundBody, '')).status, 401);
  assert.deepEqual(reads, []);
  paymentRead = { ...payment, id: 'pay_Wrong' };
  assert.equal((await deliver(refundBody)).status, 503);

  paymentRead = payment;
  result = { data: 'recorded' };
  assert.equal((await deliver(refundBody, sign(refundBody), 'evt_refund')).status, 200);
  assert.deepEqual(calls.at(-1), ['record_signed_regional_prepaid_adjustment', {
    p_brand: 'regional-qa', p_event: 'evt_refund', p_body_digest: createHash('sha256').update(refundBody).digest('hex'),
    p_order: payment.order_id, p_payment: payment.id, p_currency: 'USD', p_total_minor: 500,
    p_event_type: 'refund.created', p_adjustment: refund.id, p_adjustment_minor: 200
  }]);
  assert.equal((await deliver(disputeBody, sign(disputeBody), 'evt_dispute')).status, 200);
  assert.equal(calls.at(-1)[1].p_adjustment, 'disp_Fixture');
  result = { data: 'already_recorded' };
  assert.equal((await deliver(disputeBody, sign(disputeBody), 'evt_dispute_replay')).status, 200);
  assert.equal(calls.at(-1)[1].p_body_digest, calls.at(-2)[1].p_body_digest);
  assert.deepEqual(reads, [payment.id, payment.id, payment.id, payment.id]);

  Object.assign(env, {
    BILLING_TEST_ENABLED: 'false', WORKSPACE_TEAM_STAGING_ENABLED: 'true', RAZORPAY_KEY_SECRET: 'fixture',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true', REGIONAL_CREDIT_CONTRACT_TEST_BRAND: 'teviq-billing-qa-7c1dd417ec11',
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_BRAND: 'teviq-billing-qa-7c1dd417ec11',
    REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT: env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT,
    REGIONAL_INR_PREPAID_TEST_ENABLED: 'true'
  });
  result = { data: 'recorded' };
  const scopedCapture = (currency, amount) => JSON.stringify({ ...event,
    payload: { payment: { entity: { ...payment, currency, amount } } }
  });
  for (const amount of [19900, 20000]) {
    assert.equal((await deliver(scopedCapture('INR', amount))).status, 200);
    assert.equal(calls.at(-1)[1].p_total_minor, amount);
    assert.equal(calls.at(-1)[1].p_brand, 'teviq-billing-qa-7c1dd417ec11');
  }
  const validCalls = calls.length;
  assert.equal((await deliver(scopedCapture('INR', 19901))).status, 200);
  assert.equal((await deliver(scopedCapture('USD', 19900))).status, 200);
  assert.equal(calls.length, validCalls);
  result = { data: 'capture_mismatch' };
  assert.equal((await deliver(scopedCapture('INR', 20000))).status, 409);
});
