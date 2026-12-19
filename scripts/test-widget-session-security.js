const assert = require('node:assert/strict');
const { resolveWidgetSession, resolvePlaygroundSession, TTL_SECONDS } = require('../services/widgetSession.service');
const { addConversationMessage, getConversationMemory, resetMemoryForTests } = require('../services/memory.service');

const seen = [];
let brainResult = { reply: 'synthetic' };
let pendingBrain;
function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('../brain/supportBrain', { processMessage: async value => {
  seen.push(value);
  if (pendingBrain) {
    pendingBrain.started.resolve();
    await pendingBrain.release.promise;
  }
  return brainResult;
} });
stub('../services/brand.service', { getBrandById: async id => ({ brandId: id, isActive: true }) });
let paused = false;
stub('../services/conversationHandoff.service', { getConversationHandoff: async () => ({ paused }) });
stub('../services/analytics.service', { appendChatLog: async () => {} });
const { handleChat } = require('../controllers/chat.controller');

async function run() {
  const old = process.env.WIDGET_SESSION_SECRET;
  const oldFetch = global.fetch;
  const oldUrl = process.env.SUPABASE_URL;
  const oldKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  try {
    process.env.WIDGET_SESSION_SECRET = 'synthetic-only-32-byte-key-for-tests';
    const now = Date.now();
    const first = resolveWidgetSession('brand-a', null, now);
    const firstActor = { userId: 'user_fixture', sessionId: 'sess_first' };
    const playground = resolvePlaygroundSession('brand-a', null, firstActor, now);
    assert.equal(resolvePlaygroundSession('brand-a', playground.token, firstActor, now).token, playground.token);
    assert.notEqual(resolvePlaygroundSession('brand-a', playground.token, { ...firstActor, sessionId: 'sess_second' }, now).customerId, playground.customerId);
    assert.notEqual(resolvePlaygroundSession('brand-a', playground.token, { ...firstActor, userId: 'user_other' }, now).customerId, playground.customerId);
    assert.notEqual(resolvePlaygroundSession('brand-b', playground.token, firstActor, now).customerId, playground.customerId);
    assert.notEqual(resolvePlaygroundSession('brand-a', first.token, firstActor, now).customerId, first.customerId);
    assert.notEqual(resolveWidgetSession('brand-a', playground.token, now).customerId, playground.customerId);
    assert.throws(() => resolvePlaygroundSession('brand-a', null, { userId: firstActor.userId }), { statusCode: 403 });
    assert.equal(resolveWidgetSession('brand-a', first.token, now).customerId, first.customerId);
    assert.notEqual(resolveWidgetSession('brand-b', first.token, now).customerId, first.customerId);
    assert.notEqual(resolveWidgetSession('brand-a', first.token, now + TTL_SECONDS * 1000).customerId, first.customerId);
    const [payload, signature] = first.token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), customer: 'victim' })).toString('base64url');
    assert.notEqual(resolveWidgetSession('brand-a', `${forged}.${signature}`, now).customerId, first.customerId);
    assert.notEqual(resolveWidgetSession('brand-a', `${first.token}.extra`, now).customerId, first.customerId);
    process.env.WIDGET_SESSION_SECRET = 'rotated-secret-that-is-at-least-32-bytes';
    assert.notEqual(resolveWidgetSession('brand-a', first.token, now).customerId, first.customerId);
    delete process.env.WIDGET_SESSION_SECRET;
    assert.throws(() => resolveWidgetSession('brand-a'), { code: 'widget_session_not_configured' });
    process.env.WIDGET_SESSION_SECRET = 'synthetic-only-32-byte-key-for-tests';

    async function request(body, expectedStatus = 200, playgroundAccess) {
      let result;
      let status = 200;
      const res = { status(code) { status = code; return this; }, json(value) { result = value; } };
      const scope = playgroundAccess ? { playground: async () => {
        if (playgroundAccess()) return true;
        res.status(403).json({ error: 'workspace_access_denied' });
        return false;
      } } : undefined;
      await handleChat({ body, auth: firstActor, ip: 'synthetic' },res,error => { throw error; },scope);
      assert.equal(status, expectedStatus);
      return result;
    }
    const response = await request({ brandId: 'brand-a', customerId: 'known-whatsapp-number', channel: 'whatsapp', message: 'Hi' });
    assert.notEqual(seen[0].customerId, 'known-whatsapp-number');
    assert.equal(seen[0].channel, 'widget');
    await request({ brandId: 'brand-a', sessionToken: response.sessionToken, customerId: 'another-victim', message: 'Follow up' });
    assert.equal(seen[1].customerId, seen[0].customerId);
    await request({ brandId: 'brand-a', customerId: 'known-whatsapp-number', message: 'Different visitor' });
    assert.notEqual(seen[2].customerId, seen[0].customerId);
    paused = true;
    const waiting = await request({ brandId: 'brand-a', sessionToken: response.sessionToken, message: 'Waiting for human' });
    assert.equal(waiting.escalated, true);
    assert.equal(seen.length, 3, 'paused widget must not call the brain');

    const billingEnv = {
      NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'true', SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
      SUPABASE_SERVICE_ROLE_KEY: 'synthetic', AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true',
      AI_FUNDED_USAGE_ENABLED: 'true', AI_WALLET_RATE_SUBPAISE_PER_MILLION: '199000000'
    };
    const previousBillingEnv = Object.fromEntries(Object.keys(billingEnv).map(key => [key, process.env[key]]));
    Object.assign(process.env, billingEnv);
    try {
      const decisions = [];
      const calls = [];
      global.fetch = async (url, options) => {
        const input = JSON.parse(options.body);
        const rpc = 'p_minimum_subpaise' in input ? 'billing_automated_channel_access' : 'funded_reply_delivery_deadline';
        assert.equal(String(url), billingEnv.SUPABASE_URL + '/rest/v1/rpc/' + rpc);
        calls.push(input);
        assert.ok(decisions.length, 'unexpected widget billing check');
        const decision = decisions.shift();
        if (decision instanceof Error) throw decision;
        return new Response(JSON.stringify(decision), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      const body = { brandId: 'brand-a', channel: 'instagram', message: 'Billing probe', sessionToken: response.sessionToken };
      await request(body);
      assert.deepEqual(calls, [], 'human handoff needs no billing access');
      paused = false;
      for (const gate of ['channel_not_in_plan', 'insufficient_credit', 'daily_spending_cap', 'cycle_spending_cap']) {
        decisions.push(gate);
        const denied = await request(body);
        assert.equal(denied.source, 'system');
        assert.equal(denied.sessionToken, response.sessionToken);
      }
      decisions.push(new Error('private database failure'));
      const outage = await request(body, 503);
      assert.doesNotMatch(JSON.stringify(outage), /private database failure/);
      assert.equal(seen.length, 3, 'denied widget work must never call the brain');
      assert.deepEqual(calls, Array.from({ length: 5 }, () => ({
        p_brand: 'brand-a', p_channel: 'widget', p_minimum_subpaise: 199
      })));

      brainResult = { reply: 'blocked by atomic reservation', limitReached: true };
      decisions.push('allowed');
      assert.equal((await request(body)).source, 'system');
      assert.equal(seen.length, 4);
      assert.equal(decisions.length, 0);
      brainResult = { reply: 'funded reply', source: 'groq' };
      decisions.push('allowed', null);
      assert.doesNotMatch(JSON.stringify(await request(body)), /funded reply/);
      decisions.push('allowed', new Date(Date.now() - 1000).toISOString());
      assert.doesNotMatch(JSON.stringify(await request(body)), /funded reply/);
      decisions.push('allowed', new Date(Date.now() + 10000).toISOString());
      assert.equal((await request(body)).reply, 'funded reply');
      assert.equal(seen.length, 7);
      assert.deepEqual(calls.slice(-2), [
        { p_brand: 'brand-a', p_channel: 'widget', p_minimum_subpaise: 199 },
        { p_brand: 'brand-a', p_channel: 'widget' }
      ]);
      process.env.NODE_ENV = 'production';
      assert.equal((await request(body)).reply, 'funded reply');
      assert.equal(decisions.length, 0);
      assert.equal(calls.length, 12, 'production must not call the staging billing decision');
    } finally {
      for (const [key, value] of Object.entries(previousBillingEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const playgroundQuestion = { brandId: 'brand-a', message: 'Fixture question', sessionToken: first.token };
    const playgroundAnswer = await request(playgroundQuestion, 200, () => true);
    assert.match(seen.at(-1).customerId, /^playground_/);
    assert.equal(seen.at(-1).channel, 'widget');
    assert.notEqual(playgroundAnswer.sessionToken, first.token);
    const beforeDenial = seen.length;
    assert.deepEqual(await request(playgroundQuestion, 403, () => false), { error: 'workspace_access_denied' });
    assert.equal(seen.length, beforeDenial);

    let mayReadAnswer = true;
    pendingBrain = { started: Promise.withResolvers(), release: Promise.withResolvers() };
    const reply = request({ ...playgroundQuestion, sessionToken: playgroundAnswer.sessionToken }, 403, () => mayReadAnswer);
    await pendingBrain.started.promise;
    mayReadAnswer = false;
    pendingBrain.release.resolve();
    assert.deepEqual(await reply, { error: 'workspace_access_denied' });
    pendingBrain = null;

    process.env.SUPABASE_URL = 'https://synthetic.invalid';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic';
    const urls = [];
    global.fetch = async url => {
      urls.push(new URL(url));
      const query = urls.at(-1).searchParams;
      return { ok: true, json: async () => [{ message: `${query.get('brand_id')}/${query.get('channel')}`, reply: 'scoped answer' }] };
    };
    resetMemoryForTests();
    for (const channel of ['widget', 'instagram', 'whatsapp']) {
      const history = await getConversationMemory('brand-a', 'same-id', channel);
      assert.equal(history[0].content, `eq.brand-a/eq.${channel}`);
      addConversationMessage('brand-a', 'same-id', 'user', `${channel} private`, channel);
    }
    assert.equal(urls.length, 3);
    for (const channel of ['widget', 'instagram', 'whatsapp']) {
      const memory = await getConversationMemory('brand-a', 'same-id', channel);
      assert.equal(memory.at(-1).content, `${channel} private`);
      assert.equal(memory.some(item => item.content.includes('other-brand-secret')), false);
    }
    const other = await getConversationMemory('brand-b', 'same-id', 'whatsapp');
    assert.equal(other[0].content, 'eq.brand-b/eq.whatsapp');
    for (const id of [null, undefined, '', 'guest']) {
      addConversationMessage('brand-a', id, 'user', 'must not share');
      assert.deepEqual(await getConversationMemory('brand-a', id), []);
    }
    // Tuple encoding prevents delimiter-based key collisions.
    addConversationMessage('a:b', 'c', 'user', 'secret', 'widget');
    addConversationMessage('a:b', 'c', 'assistant', 'secret answer', 'widget');
    const separate = await getConversationMemory('a', 'b:c', 'widget');
    assert.equal(separate.some(item => item.content === 'secret'), false);
    console.log('PASS signed widget sessions, staging funded access before generation and before delivery, and channel/tenant isolation');
  } finally {
    for (const [key, value] of [['WIDGET_SESSION_SECRET', old], ['SUPABASE_URL', oldUrl], ['SUPABASE_SERVICE_ROLE_KEY', oldKey]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    global.fetch = oldFetch;
    resetMemoryForTests();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
