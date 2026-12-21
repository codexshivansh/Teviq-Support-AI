const assert = require('node:assert/strict');
const express = require('express');
const supabase = require('@supabase/supabase-js');
const metadata = require('../services/clerkMetadata.service');
const rehearsal = require('../services/regionalRechargeReconciliation.service');
const billingGateway = require('../services/billingGateway.service');
const { createBillingGateway } = billingGateway;

const stagingUrl = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const dashboard = 'https://fixture-dashboard.example';
const actor = 'user_RegionalReviewer';
const quoteId = '12425c05-6d6b-443a-ba44-4482b4c55e32';
const calls = [];
let currentRole = 'platform_owner';
let staleAfterRead = false;
let refusal;
let currentRequest;
let sessionStatus = 'active';
let afterProviderRead;
let losePostingResponse = false;
let postingRefusal;
let alreadyPosted = false;
const postingEvents = [];
const payment = {
  entity: 'payment', id: 'pay_PrivateFixture', order_id: 'order_PrivateFixture',
  status: 'captured', captured: true, currency: 'USD', amount: 500,
  amount_refunded: 0, refund_status: null, created_at: 1797879999
};
const evidence = {
  quote: {
    workspaceId: 'regional-qa', rechargeId: quoteId, providerOrderId: payment.order_id, market: 'international',
    priceVersion: 'credit-recharge-usd-v1', currency: 'USD', totalMinor: 500
  },
  receipt: { providerPaymentId: payment.id, paymentCreatedEpoch: payment.created_at, bodyDigest: 'private-digest' }
};
billingGateway.createBillingGateway = options => createBillingGateway({
  ...options,
  async fetchImpl(url, { method }) {
    assert.equal(method, 'GET');
    const path = new URL(url).pathname;
    const replies = {
      '/v1/orders/order_PrivateFixture': {
        entity: 'order', id: payment.order_id, receipt: quoteId, amount: 500, currency: 'USD', amount_paid: 500,
        amount_due: 0, attempts: 1, status: 'paid', notes: {
          teviq_workspace_id: 'regional-qa', teviq_credit_price_version: 'credit-recharge-usd-v1'
        }
      },
      '/v1/orders/order_PrivateFixture/payments': { count: 1, items: [payment] },
      '/v1/payments/pay_PrivateFixture/refunds': { entity: 'collection', count: 0, items: [] },
      '/v1/disputes': { entity: 'collection', count: 0, items: [], has_more: false },
      '/v1/payments/pay_PrivateFixture': payment
    };
    assert.ok(replies[path]);
    if (path === '/v1/payments/pay_PrivateFixture') {
      postingEvents.push('provider_payment');
      afterProviderRead?.();
    }
    return { ok: true, json: async () => replies[path] };
  }
});
const entry = {
  quoteId, currency: 'USD', totalMinor: 500, reason: 'provider_create_unconfirmed', creditPosted: false
};
const db = {
  async rpc(name, params) {
    calls.push(name);
    if (name === 'platform_team_role') {
      assert.deepEqual(params, { p_user_id: actor });
      return { data: currentRole };
    }
    if (name === 'read_regional_prepaid_operator_posting_evidence' || name === 'post_reviewed_regional_prepaid_capture') {
      const expected = { p_brand: 'regional-qa', p_operator: actor, p_quote: quoteId, p_test_key_id: 'rzp_test_ReviewFixture' };
      if (name === 'read_regional_prepaid_operator_posting_evidence') {
        assert.deepEqual(params, expected);
        postingEvents.push('read_server_evidence');
        return { data: { status: 'ready', evidence } };
      }
      assert.deepEqual(params, { ...expected, p_evidence: evidence });
      postingEvents.push('atomic_post');
      if (postingRefusal) return { data: postingRefusal };
      const status = alreadyPosted ? 'already_posted' : 'posted';
      alreadyPosted = true;
      return losePostingResponse ? { error: new Error('private provider material') } : { data: status };
    }
    assert.equal(name, 'list_regional_prepaid_reviews');
    assert.deepEqual(params, { p_brand: 'regional-qa', p_operator: actor, p_after: quoteId });
    if (staleAfterRead) currentRole = null;
    if (refusal) return { data: { status: refusal } };
    return {
      data: {
        status: 'ok', nextAfterQuoteId: null, privatePayload: 'private',
        entries: [{ ...entry, providerEventId: 'private', bodyDigest: 'private' }]
      }
    };
  }
};
supabase.createClient = () => db;
metadata.getClerkClient = () => ({
  sessions: { getSession: async sessionId => {
    postingEvents.push('clerk_session');
    return { status: sessionStatus, id: sessionId, userId: actor };
  } }
});
metadata.getUserPublicMetadata = async () => ({ role: 'teviq_admin' });
let rehearsalStatus = 'capture_verified';
let revokeDuringRehearsal = false;
let rehearsalCalls = 0;
rehearsal.rehearseRegionalRechargeCapture = async (input, dependencies) => {
  assert.deepEqual(input, { brandId: 'regional-qa', operatorId: actor, quoteId });
  assert.equal(dependencies.db, db);
  assert.equal(dependencies.gateway.keyId, 'rzp_test_ReviewFixture');
  rehearsalCalls++;
  if (revokeDuringRehearsal) currentRole = null;
  return rehearsalStatus;
};

(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', AI_TRIAL_METERING_ENABLED: 'true',
    PLATFORM_TEAM_STAGING_ENABLED: 'true', ISOLATED_TEST_DASHBOARD_URL: dashboard,
    SUPABASE_URL: stagingUrl, ISOLATED_TEST_SUPABASE_URL: stagingUrl,
    SUPABASE_SERVICE_ROLE_KEY: 'fixture', PRODUCTION_SUPABASE_URL: 'https://production.example',
    REGIONAL_PREPAID_REVIEW_TEST_BRAND: 'regional-qa', REGIONAL_PREPAID_REVIEW_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED: 'false', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    RAZORPAY_KEY_ID: 'rzp_test_ReviewFixture', RAZORPAY_KEY_SECRET: 'fixture',
    REGIONAL_PREPAID_POSTING_TEST_ENABLED: 'true', REGIONAL_PREPAID_POSTING_TEST_BRAND: 'regional-qa',
    REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED: 'false'
  });
  const app = express();
  app.use((req, _res, next) => {
    currentRequest = req;
    req.auth = {
      sessionType: 'clerk', userId: actor, sessionId: 'sess_fixture',
      claims: { sub: actor, sid: 'sess_fixture', azp: dashboard,
        iat: Math.floor(Date.now() / 1000), fva: req.get('x-stale-mfa') ? [9, 10] : [1, 1] }
    };
    next();
  }, require('../routes/adminBilling.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const path = `http://127.0.0.1:${server.address().port}/regional-recharge-reviews`;
  const request = (query = `?afterQuoteId=${quoteId}`, headers) =>
    fetch(path + query, { headers, signal: AbortSignal.timeout(3000) });
  try {
    process.env.REGIONAL_PREPAID_REVIEW_TEST_ENABLED = 'false';
    assert.equal((await request()).status, 404);
    process.env.REGIONAL_PREPAID_REVIEW_TEST_ENABLED = 'true';
    process.env.PLATFORM_TEAM_STAGING_ENABLED = 'false';
    assert.equal((await request()).status, 404);
    process.env.PLATFORM_TEAM_STAGING_ENABLED = 'true';
    assert.equal((await request(undefined, { 'x-stale-mfa': 'true' })).status, 403);
    assert.equal((await request('?brandId=other')).status, 400);
    assert.equal((await request('?afterQuoteId=bad')).status, 400);
    assert.ok(calls.every(name => name === 'platform_team_role'));
    calls.length = 0;

    const response = await request();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { entries: [entry], nextAfterQuoteId: null });
    assert.deepEqual(calls, ['platform_team_role', 'list_regional_prepaid_reviews', 'platform_team_role']);

    refusal = 'operator_unavailable';
    assert.equal((await request()).status, 403);
    refusal = null;
    staleAfterRead = true;
    const revoked = await request();
    assert.equal(revoked.status, 403);
    assert.deepEqual(await revoked.json(), { error: 'platform_owner_required' });
    console.log('PASS private scoped regional review, recent MFA, role recheck and sanitized response');

    currentRole = 'platform_owner';
    const rehearse = (options = {}, id = quoteId, query = '') =>
      fetch(`${path}/${id}/rehearse${query}`, { method: 'POST', ...options, signal: AbortSignal.timeout(3000) });
    assert.equal((await rehearse()).status, 404);
    process.env.REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED = 'true';
    assert.equal((await rehearse({ method: 'GET' })).status, 404);
    assert.equal((await rehearse({ headers: { 'x-stale-mfa': 'true' } })).status, 403);
    assert.equal((await rehearse({}, 'not-a-uuid')).status, 400);
    assert.equal((await rehearse({}, quoteId, '?brandId=other')).status, 400);
    assert.equal((await rehearse({ body: '{}' })).status, 400);
    assert.equal(rehearsalCalls, 0);

    const verified = await rehearse();
    assert.equal(verified.status, 200);
    assert.equal(verified.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await verified.json(), { quoteId, status: 'capture_verified', postingAttempted: false });
    rehearsalStatus = 'review_unavailable';
    assert.equal((await rehearse()).status, 409);
    rehearsalStatus = 'capture_verified';
    revokeDuringRehearsal = true;
    assert.equal((await rehearse()).status, 403);
    assert.equal(rehearsalCalls, 3);
    console.log('PASS capture rehearsal accepts only the quote ID with recent MFA and rechecks authority before returning');

    currentRole = 'platform_owner';
    const post = (options = {}, id = quoteId, query = '') =>
      fetch(`${path}/${id}/post${query}`, { method: 'POST', ...options, signal: AbortSignal.timeout(3000) });
    postingEvents.length = 0;
    assert.equal((await post()).status, 404);
    process.env.REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED = 'true';
    assert.equal((await post({ method: 'GET' })).status, 404);
    assert.equal((await post({ headers: { 'x-stale-mfa': 'true' } })).status, 403);
    assert.equal((await post({}, 'not-a-uuid')).status, 400);
    assert.equal((await post({}, quoteId, '?brandId=other')).status, 400);
    assert.equal((await post({ body: '{}' })).status, 400);
    assert.ok(postingEvents.every(event => event === 'clerk_session'));

    for (const [change, expected] of [
      [() => { sessionStatus = 'revoked'; }, 'platform_access_denied'],
      [() => { currentRequest.auth.claims.iat -= 600; }, 'platform_reverification_required'],
      [() => { currentRole = 'support_staff'; }, 'platform_owner_required']
    ]) {
      postingEvents.length = 0;
      afterProviderRead = change;
      const denied = await post();
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await denied.json(), { error: expected });
      assert.deepEqual(postingEvents, ['clerk_session', 'read_server_evidence', 'provider_payment', 'clerk_session']);
      sessionStatus = 'active';
      currentRole = 'platform_owner';
    }

    afterProviderRead = undefined;
    postingRefusal = 'review_mismatch';
    const reviewRequired = await post();
    assert.equal(reviewRequired.status, 409);
    assert.deepEqual(await reviewRequired.json(), { quoteId, error: 'regional_reconciliation_review_required' });
    assert.equal(alreadyPosted, false);
    postingRefusal = undefined;

    postingEvents.length = 0;
    losePostingResponse = true;
    const unknown = await post();
    assert.equal(unknown.status, 503);
    assert.equal(unknown.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await unknown.json(), { quoteId, error: 'regional_reconciliation_posting_unconfirmed', retryWithSameQuoteId: true });
    assert.deepEqual(postingEvents, ['clerk_session', 'read_server_evidence', 'provider_payment', 'clerk_session', 'atomic_post']);
    losePostingResponse = false;
    const replay = await post();
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { quoteId, status: 'already_posted' });
    console.log('PASS operator post refreshes Clerk, role and MFA after provider reads, with safe quote-only replay');

  } finally {
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
