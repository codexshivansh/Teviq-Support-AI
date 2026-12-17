const assert = require('node:assert/strict');
const { resolveWidgetSession, TTL_SECONDS } = require('../services/widgetSession.service');
const { addConversationMessage, getConversationMemory, resetMemoryForTests } = require('../services/memory.service');

const seen = [];
let brainResult = { reply: 'synthetic' };
function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('../brain/supportBrain', { processMessage: async value => { seen.push(value); return brainResult; } });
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

    async function request(body, expectedStatus = 200) {
      let result;
      let status = 200;
      await handleChat({ body, ip: 'synthetic' },
        { status(code) { status = code; return this; }, json(value) { result = value; } }, error => { throw error; });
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
        assert.equal(String(url), billingEnv.SUPABASE_URL + '/rest/v1/rpc/billing_automated_channel_access');
        calls.push(JSON.parse(options.body));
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
      decisions.push('allowed', 'channel_not_in_plan');
      assert.doesNotMatch(JSON.stringify(await request(body)), /funded reply/);
      decisions.push('allowed', 'allowed');
      assert.equal((await request(body)).reply, 'funded reply');
      assert.equal(seen.length, 6);
      assert.deepEqual(calls.slice(-2), [
        { p_brand: 'brand-a', p_channel: 'widget', p_minimum_subpaise: 199 },
        { p_brand: 'brand-a', p_channel: 'widget', p_minimum_subpaise: null }
      ]);
      process.env.NODE_ENV = 'production';
      assert.equal((await request(body)).reply, 'funded reply');
      assert.equal(decisions.length, 0);
      assert.equal(calls.length, 10, 'production must not call the staging billing decision');
    } finally {
      for (const [key, value] of Object.entries(previousBillingEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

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
