const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://test-project.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.GROQ_API_KEY = 'test-key';
process.env.AI_TRIAL_METERING_ENABLED = 'true';
process.env.AI_WALLET_FOUNDATION_ENABLED = 'true';
process.env.AI_FUNDED_USAGE_ENABLED = 'true';
process.env.AI_WALLET_RATE_SUBPAISE_PER_MILLION = '199000000';

const { callGroq } = require('../services/ai.service');
const originalFetch = global.fetch;
const events = [];
let providerFails = false;
let reserveOutcome = 'allowed';

global.fetch = async (raw, options = {}) => {
  const url = new URL(raw);
  const body = options.body ? JSON.parse(options.body) : null;
  if (url.pathname.endsWith('/rpc/reserve_funded_ai_usage')) {
    events.push({ kind: 'reserve', body });
    assert.equal(body.p_brand, 'customer-a');
    assert.equal(body.p_channel, 'instagram');
    assert.ok(body.p_max_tokens > 1024);
    assert.equal(body.p_rate, 199000000, '₹199 = 19,900 paise × 10,000 subpaise');
    return { ok: true, async text() { return JSON.stringify(reserveOutcome); } };
  }
  if (url.hostname === 'api.groq.com') {
    events.push({ kind: 'groq' });
    if (providerFails) throw new Error('Simulated provider timeout');
    return { ok: true, async json() { return {
      choices: [{ message: { content: 'A complete answer.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 }
    }; } };
  }
  if (url.pathname.endsWith('/rpc/settle_funded_ai_usage')) {
    events.push({ kind: 'settle', body });
    return { ok: true, async text() { return JSON.stringify(body.p_total === null ? 'unknown' : 'settled'); } };
  }
  throw new Error(`Unexpected URL ${url}`);
};

(async () => {
  assert.equal(await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }), 'A complete answer.');
  assert.deepEqual(events.map(event => event.kind), ['reserve', 'groq', 'settle']);
  assert.equal(events[2].body.p_total, 170);
  assert.equal(events[0].body.p_id, events[2].body.p_id);

  events.length = 0;
  providerFails = true;
  await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }),
    /Simulated provider timeout/);
  assert.deepEqual(events.map(event => event.kind), ['reserve', 'groq', 'settle']);
  assert.equal(events[2].body.p_total, null);
  assert.equal(events[0].body.p_id, events[2].body.p_id);

  for (const outcome of ['insufficient_credit', 'daily_spending_cap', 'cycle_spending_cap']) {
    events.length = 0;
    reserveOutcome = outcome;
    await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }),
      { code: 'ai_trial_limit', limitReason: outcome });
    assert.deepEqual(events.map(event => event.kind), ['reserve']);
  }
  for (const rate of ['', '19900000000', '1990000', '1', '1.99e8']) {
    events.length = 0;
    process.env.AI_WALLET_RATE_SUBPAISE_PER_MILLION = rate;
    await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }),
      /rate does not match the approved INR price/);
    assert.deepEqual(events, [], 'misconfigured price must make no reservation or provider call');
  }
  console.log('PASS funded Groq: reserve before provider, settle actual, hold unknown, block unfunded');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { global.fetch = originalFetch; });
