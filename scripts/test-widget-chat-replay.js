const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');

function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

const stage = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
Object.assign(process.env, {
  NODE_ENV: 'staging', SUPABASE_URL: stage, SUPABASE_SERVICE_ROLE_KEY: 'fixture',
  ISOLATED_TEST_SUPABASE_URL: stage, PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co',
  BILLING_TEST_ENABLED: 'true', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', CREDIT_USAGE_ATTRIBUTION_TEST_ENABLED: 'true',
  AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true',
  WIDGET_CHAT_REPLAY_TEST_ENABLED: 'true', WIDGET_CHAT_REPLAY_CLEANUP_TEST_ENABLED: 'true',
  WIDGET_SESSION_SECRET: 'fixture-widget-secret-only-32-bytes'
});

const calls = [];
const savedMessages = [];
let controlled;
let paused = false;
let validDelivery = true;
let validAdmission = true;
let loseReceiptResponse = false;
const { isWidgetReplayPreviewTarget, createWidgetBillingAccess } = require('../services/billingAutomationAccess.service');
const { INR_PREPAID_RATE_SUBPAISE_PER_MILLION } = require('../services/walletPricing.service');
stub('../services/brand.service', { getBrandById: async id => ({ isActive: id !== 'inactive' }) });
stub('../services/conversationHandoff.service', { getConversationHandoff: async () => ({ paused }) });
stub('../services/analytics.service', { appendChatLog: async entry => { savedMessages.push(entry); } });
stub('../services/billingAutomationAccess.service', {
  stagedFundedUsageEnabled: () => true,
  isWidgetReplayPreviewTarget,
  createWidgetBillingAccess: () => ({
    admit: async () => validAdmission ? 'allowed' : 'insufficient_credit',
    deliveryDeadline: async () => validDelivery ? Infinity : null
  })
});
stub('../brain/supportBrain', { processMessage: async input => {
  calls.push(input);
  if (controlled) {
    controlled.started.resolve();
    await controlled.finish.promise;
  }
  return { reply: 'Fixture answer', source: 'groq', intent: 'general_faq',
    products: [{ title: 'Fixture product' }], leadCaptured: false };
} });

async function verifyPreviewAccess() {
  const originalFetch = global.fetch;
  const preview = {
    ...process.env,
    BILLING_TEST_ENABLED: 'false',
    WIDGET_CHAT_REPLAY_PREVIEW_TEST_BRAND: 'shop-a',
    AI_WALLET_RATE_SUBPAISE_PER_MILLION: String(INR_PREPAID_RATE_SUBPAISE_PER_MILLION)
  };
  const scope = { brandId: 'shop-a', channel: 'widget' };
  const checks = [];
  let deadline = 'infinity';
  global.fetch = async raw => {
    const endpoint = new URL(raw).pathname.split('/').at(-1);
    checks.push(endpoint);
    return Response.json(endpoint === 'funded_reply_delivery_deadline' ? deadline : 'allowed');
  };
  try {
    assert.equal(createWidgetBillingAccess(preview, 'shop-b'), null);
    assert.equal(createWidgetBillingAccess({ ...preview, NODE_ENV: 'production' }, 'shop-a'), null);
    const access = createWidgetBillingAccess(preview, 'shop-a');
    assert.equal(await access.admit({ ...scope, channel: 'whatsapp' }), 'channel_not_in_plan');
    assert.deepEqual(checks, []);
    assert.equal(await access.admit(scope), 'channel_not_in_plan');
    assert.deepEqual(checks, ['funded_reply_delivery_deadline']);
    deadline = new Date(Date.now() + 60_000).toISOString();
    assert.equal(await access.admit(scope), 'allowed');
    assert.deepEqual(checks.slice(1), ['funded_reply_delivery_deadline', 'billing_automated_channel_access']);
  } finally {
    global.fetch = originalFetch;
  }
}

async function run() {
  await verifyPreviewAccess();
  const db = new PGlite();
  const originalFetch = global.fetch;
  let server;
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role;
      create table brands(id text primary key,is_active boolean not null default true);
      insert into brands(id) values('shop-a'),('shop-b');
      create schema teviq_billing_private;
      create table instagram_webhook_events(message_id text primary key);`);
    for (const file of ['0028_add_channel_message_inbox.sql','0029_add_channel_inbox_review.sql','0030_add_conversation_handoffs.sql']) {
      await db.exec(fs.readFileSync(`supabase/migrations/${file}`, 'utf8'));
    }
    for (const table of ['chat_logs','conversation_states','leads','return_requests']) {
      await db.exec(`create table ${table}(brand_id text,customer_id text,content text)`);
    }
    for (const file of ['0032_add_support_data_erasure.sql','20261218194000_workspace_manual_reply_reservations.sql',
      '20261218195000_include_manual_replies_in_support_erasure.sql','20261220203000_fence_widget_request_replays.sql']) {
      await db.exec(fs.readFileSync(`supabase/migrations/${file}`, 'utf8'));
    }
    const rpc = {
      claim_widget_chat_operation: 'p_brand p_customer p_request p_fingerprint p_expires_at',
      finish_widget_chat_operation: 'p_id p_brand p_customer p_response p_status'
    };
    global.fetch = async (raw, options) => {
      const url = new URL(raw);
      if (url.origin !== stage) return originalFetch(raw, options);
      const operation = url.pathname.split('/').at(-1);
      assert.ok(Object.hasOwn(rpc, operation), `Unexpected RPC ${operation}`);
      const args = JSON.parse(options.body);
      const list = rpc[operation].split(' ').map(key => args[key]);
      const binds = list.map((_, i) => `$${i + 1}`).join(',');
      const { rows: [row] } = await db.query(`select public.${operation}(${binds}) as value`, list);
      if (loseReceiptResponse && operation === 'finish_widget_chat_operation') throw new Error('response lost after commit');
      return Response.json(row.value);
    };

    const app = express();
    app.use(express.json());
    app.use('/api/chat', require('../routes/chat.routes'));
    server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/chat`;
    async function post(path, body) {
      const response = await fetch(base + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
      });
      return { status: response.status, cache: response.headers.get('cache-control'), body: await response.json() };
    }
    const sessionA = await post('/session', { brandId: 'shop-a' });
    const sessionB = await post('/session', { brandId: 'shop-b' });
    assert.equal(sessionA.status, 200);
    assert.equal(sessionA.cache, 'no-store');
    assert.notEqual(sessionA.body.sessionToken, sessionB.body.sessionToken);
    assert.equal((await post('/session', { brandId: 'inactive' })).status, 403);
    const original = { brandId: 'shop-a', sessionToken: sessionA.body.sessionToken, requestId: randomUUID(),
      message: 'Fixture question', context: { orderId: 'CASE-123' } };
    assert.equal((await post('', { ...original, sessionToken: sessionB.body.sessionToken })).body.error, 'widget_session_expired');
    assert.equal((await post('', { ...original, requestId: 'bad' })).body.error, 'invalid_widget_request_id');
    controlled = { started: Promise.withResolvers(), finish: Promise.withResolvers() };
    const first = post('', original);
    await controlled.started.promise;
    const simultaneous = await post('', original);
    assert.equal(simultaneous.status, 409);
    assert.equal(simultaneous.body.error, 'widget_request_processing');
    const conflicting = await post('', { ...original, context: { orderId: 'CASE-456' } });
    assert.equal(conflicting.status, 409);
    assert.equal(conflicting.body.error, 'widget_request_conflict');
    assert.equal(calls.length, 1);
    assert.match(calls[0].replyOperationId, /^[0-9a-f-]{36}$/);
    controlled.finish.resolve();
    const response = await first;
    controlled = null;
    assert.equal(response.status, 200);
    assert.deepEqual(await post('', original), response);

    paused = true;
    assert.match((await post('', original)).body.reply, /paused/);
    paused = false;
    validDelivery = false;
    assert.match((await post('', original)).body.reply, /unavailable/);
    validDelivery = true;
    assert.equal(calls.length, 1);

    const other = { ...original, brandId: 'shop-b', sessionToken: sessionB.body.sessionToken };
    loseReceiptResponse = true;
    assert.equal((await post('', other)).status, 503);
    loseReceiptResponse = false;
    assert.equal((await post('', other)).body.reply, 'Fixture answer');
    assert.equal(calls.length, 2);
    assert.notEqual(calls[0].replyOperationId, calls[1].replyOperationId);
    const { rows: [beforeErasure] } = await db.query(
      'select response from teviq_billing_private.widget_chat_operations where id=$1', [calls[0].replyOperationId]
    );
    assert.equal(beforeErasure.response.sessionToken, undefined);
    const { rows: [{ erased }] } = await db.query("select public.erase_customer_support_records('shop-a',$1,true) as erased", [calls[0].customerId]);
    assert.equal(erased.widget_chat_operations, 1);
    assert.equal((await post('', original)).body.error, 'widget_session_expired');
    assert.equal((await post('', other)).body.reply, 'Fixture answer');
    assert.equal(calls.length, 2);

    // Retention purges both kinds of records while a valid capability can
    // still replay its completed answer.
    await db.exec("update teviq_billing_private.erased_widget_sessions set expires_at=now()-interval '1 second'");
    const { rows: [purge] } = await db.query('select public.purge_expired_widget_chat_operations() as count');
    assert.equal(purge.count, 1);
    assert.equal((await post('', other)).body.reply, 'Fixture answer');
    validAdmission = false;
    const blocked = { ...other, requestId: randomUUID(), message: 'Please contact me at buyer@example.com' };
    assert.match((await post('', blocked)).body.reply, /unavailable/);
    assert.match((await post('', blocked)).body.reply, /unavailable/);
    assert.equal(calls.length, 2);
    assert.equal(savedMessages.length, 1);
    assert.equal(savedMessages[0].brandId, 'shop-b');
    assert.doesNotMatch(savedMessages[0].message, /buyer@example.com/);
    assert.equal((await db.query("select has_function_privilege('authenticated','public.claim_widget_chat_operation(text,text,uuid,text,timestamptz)','execute') as allowed")).rows[0].allowed, false);
    process.env.WIDGET_CHAT_REPLAY_TEST_ENABLED = 'false';
    assert.equal((await post('', other)).status, 503);
    assert.equal(calls.length, 2);
    process.env.WIDGET_CHAT_REPLAY_TEST_ENABLED = 'true';
    process.env.BILLING_TEST_ENABLED = 'false';
    assert.equal((await post('/session', { brandId: 'shop-a' })).status, 503);
    process.env.WIDGET_CHAT_REPLAY_PREVIEW_TEST_BRAND = 'shop-a';
    const preview = await post('/session', { brandId: 'shop-a' });
    assert.equal(preview.status, 200);
    assert.equal((await post('/session', { brandId: 'shop-b' })).status, 503);
    assert.equal((await post('', { brandId: 'shop-a', sessionToken: preview.body.sessionToken,
      message: 'No replay capability' })).body.error, 'invalid_widget_request_id');
    const previewRequest = { ...original, sessionToken: preview.body.sessionToken, requestId: randomUUID() };
    assert.match((await post('', previewRequest)).body.reply, /unavailable/);
    assert.equal(calls.length, 2);
    validAdmission = true;
    assert.equal((await post('', { ...previewRequest, requestId: randomUUID() })).body.reply, 'Fixture answer');
    assert.equal(calls.length, 3);
    console.log('PASS signed widget operation scope, concurrent processing fence, exact replay, current delivery gates, expiry and support erasure');
  } finally {
    controlled?.finish.resolve();
    global.fetch = originalFetch;
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    await db.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
