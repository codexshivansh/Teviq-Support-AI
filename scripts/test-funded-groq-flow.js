const assert = require('node:assert/strict');

process.env.SUPABASE_URL = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
process.env.NODE_ENV = 'staging';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.GROQ_API_KEY = 'test-key';
process.env.AI_TRIAL_METERING_ENABLED = 'true';
process.env.AI_WALLET_FOUNDATION_ENABLED = 'true';
process.env.AI_FUNDED_USAGE_ENABLED = 'true';
process.env.AI_WALLET_RATE_SUBPAISE_PER_MILLION = '199000000';

const { callGroq } = require('../services/ai.service');
const originalFetch = global.fetch;
const originalWarn = console.warn;
const providerWarnings = [];
console.warn = (...args) => providerWarnings.push(args);
const events = [];
let providerFails = false;
let providerStatus;
let settlementUnavailable = false;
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
    if (providerStatus) return {
      ok: false, status: providerStatus,
      headers: new Headers({ 'x-request-id': 'req_groqTest123' }),
      async json() { return { error: { message: 'private-groq-payload', code: providerStatus === 401 ? 'invalid_api_key' : 'internal_error' } }; }
    };
    return { ok: true, status: 200, async json() { return {
      id: 'chatcmpl-mockedReceipt', x_groq: { id: 'req_mockedGroqReceipt' },
      choices: [{ message: { content: 'A complete answer.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 }
    }; } };
  }
  if (/\/rpc\/settle_funded_(?:groq|ai)_usage$/.test(url.pathname)) {
    events.push({ kind: 'settle', body });
    if (settlementUnavailable) throw new Error('Settlement response was lost');
    return { ok: true, async text() { return JSON.stringify(body.p_total === null ? 'unknown' : 'settled'); } };
  }
  if (url.pathname.endsWith('/rpc/queue_funded_groq_receipt')) {
    events.push({ kind: 'queue', body });
    return { ok: true, async text() { return JSON.stringify('settlement_pending'); } };
  }
  throw new Error(`Unexpected URL ${url}`);
};

(async () => {
  assert.equal(await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }), 'A complete answer.');
  assert.deepEqual(events.map(event => event.kind), ['reserve', 'groq', 'settle']);
  assert.equal(events[2].body.p_total, 170);
  assert.equal(events[2].body.p_request_id, 'req_mockedGroqReceipt');
  assert.equal(events[2].body.p_completion_id, 'chatcmpl-mockedReceipt');
  assert.equal(events[2].body.p_http_status, 200);
  assert.equal(events[0].body.p_id, events[2].body.p_id);

  events.length = 0;
  providerFails = true;
  await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }),
    /Simulated provider timeout/);
  assert.deepEqual(events.map(event => event.kind), ['reserve', 'groq', 'settle']);
  assert.equal(events[2].body.p_total, null);
  assert.equal(events[2].body.p_request_id, undefined);
  assert.equal(events[0].body.p_id, events[2].body.p_id);

  providerFails = false;
  providerStatus = 401;
  events.length = 0;
  await assert.rejects(callGroq('Private question', { brandId: 'customer-a', channel: 'instagram' }), {
    message: 'Groq returned HTTP 401'
  });
  assert.deepEqual(events.map(event => event.kind), ['reserve', 'groq', 'settle']);
  assert.equal(events[2].body.p_total, 0);
  assert.deepEqual(providerWarnings.at(-1), ['[ai-usage] Groq request failed', {
    reservationId: events[0].body.p_id, outcome: 'invalid_api_key',
    httpStatus: 401, providerRequestId: 'req_groqTest123'
  }]);
  assert.ok(!JSON.stringify(providerWarnings).includes('private-groq-payload'));
  assert.ok(!JSON.stringify(providerWarnings).includes('Private question'));
  providerStatus = 500;
  events.length = 0;
  await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }), {
    message: 'Groq returned HTTP 500'
  });
  assert.equal(events[2].body.p_total, null, 'an ambiguous failure must retain the reservation');
  assert.equal(events[2].body.p_request_id, 'req_groqTest123');
  assert.equal(events[2].body.p_http_status, 500);
  providerStatus = undefined;

  events.length = 0;
  settlementUnavailable = true;
  assert.equal(await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }), 'A complete answer.');
  assert.deepEqual(events.map(event => event.kind), ['reserve','groq','settle','queue']);
  assert.deepEqual(events[2].body, events[3].body);
  events.length = 0;
  providerStatus = 500;
  await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram' }), /HTTP 500/);
  assert.deepEqual(events.map(event => event.kind), ['reserve','groq','settle']);
  providerStatus = undefined;
  settlementUnavailable = false;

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
  .finally(() => { global.fetch = originalFetch; console.warn = originalWarn; });
