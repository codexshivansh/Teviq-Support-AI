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
let providerModel = 'openai/gpt-oss-20b-actual';
let cachedTokens = 128;
let settlementUnavailable = false;
let reserveOutcome = 'allowed';
let incompleteReply = false;

global.fetch = async (raw, options = {}) => {
  const url = new URL(raw);
  const body = options.body ? JSON.parse(options.body) : null;
  if (url.pathname.endsWith('/rpc/read_staged_regional_meta_route')) {
    assert.equal(body.p_brand, 'customer-a');
    return { ok: true, async text() { return 'null'; } };
  }
  if (/\/rpc\/reserve_funded_(?:ai|chat)_usage$/.test(url.pathname)) {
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
    const truncated = incompleteReply;
    incompleteReply = false;
    return { ok: true, status: 200, async json() { return {
      id: 'chatcmpl-mockedReceipt', x_groq: { id: 'req_mockedGroqReceipt' }, model: providerModel,
      choices: [{ message: { content: truncated ? 'Incomplete' : 'A complete answer.' }, finish_reason: truncated ? 'length' : 'stop' }],
      usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170,
        prompt_tokens_details: { cached_tokens: cachedTokens, ignored: 'private' } }
    }; } };
  }
  if (url.pathname.endsWith('/rpc/record_funded_groq_usage_with_cost_evidence')) {
    const kind = body.p_queue_recovery ? 'queue' : 'settle';
    events.push({ kind, body });
    if (settlementUnavailable && kind === 'settle') throw new Error('Settlement response was lost');
    return { ok: true, async text() { return JSON.stringify(kind === 'queue' ? 'settlement_pending' : 'settled'); } };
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
  assert.equal(events[2].body.p_response_model, providerModel);
  assert.notEqual(events[2].body.p_response_model, events[0].body.p_model);
  assert.equal(events[2].body.p_cached_prompt_tokens, 128);
  assert.equal(events[2].body.p_queue_recovery, false);
  assert.equal(events[0].body.p_id, events[2].body.p_id);

  for (const invalidCache of [undefined, -1, 151, '128', 1.5]) {
    cachedTokens = invalidCache;
    events.length = 0;
    await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' });
    assert.equal(events[2].body.p_total, 170);
    assert.equal(events[2].body.p_cached_prompt_tokens, null);
    assert.ok(!JSON.stringify(events[2].body).includes('private'));
  }
  cachedTokens = 0;
  providerModel = 'invalid model name';
  events.length = 0;
  await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' });
  assert.equal(events[2].body.p_cached_prompt_tokens, 0);
  assert.equal(events[2].body.p_response_model, null);
  providerModel = undefined;
  cachedTokens = undefined;
  events.length = 0;
  await callGroq('Question', { brandId: 'customer-a', channel: 'instagram' });
  assert.equal(events[2].body.p_response_model, undefined);
  assert.equal(events[2].body.p_cached_prompt_tokens, undefined);
  providerModel = 'openai/gpt-oss-20b-actual';
  cachedTokens = 128;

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
  assert.deepEqual({ ...events[2].body, p_queue_recovery: true }, events[3].body);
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
  Object.assign(process.env,{
    AI_WALLET_RATE_SUBPAISE_PER_MILLION: '199000000', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    CREDIT_USAGE_ATTRIBUTION_TEST_ENABLED: 'true', ISOLATED_TEST_SUPABASE_URL: process.env.SUPABASE_URL,
    PRODUCTION_SUPABASE_URL: 'https://isolated-production-fixture.supabase.co'
  });
  const operation = { id: '31bbf378-33fb-499c-adde-20752ab00315', origin: 'customer' };
  events.length = 0;
  reserveOutcome = 'allowed';
  incompleteReply = true;
  assert.equal(await callGroq('Question', { brandId: 'customer-a', channel: 'instagram', operation }), 'A complete answer.');
  assert.deepEqual(events.map(event => event.kind), ['reserve','groq','settle','reserve','groq','settle']);
  assert.deepEqual(events.filter(event => event.kind === 'reserve').map(({ body }) =>
    [body.p_operation,body.p_origin,body.p_attempt]), [[operation.id,'customer',1],[operation.id,'customer',2]]);
  assert.notEqual(events[0].body.p_id,events[3].body.p_id);
  events.length = 0;
  reserveOutcome = 'duplicate';
  await assert.rejects(callGroq('Question', { brandId: 'customer-a', channel: 'instagram', operation }),
    { code: 'ai_trial_limit', limitReason: 'duplicate' });
  assert.deepEqual(events.map(event => event.kind), ['reserve']);
  console.log('PASS funded Groq: reserve before provider, settle actual, hold unknown, block unfunded');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => { global.fetch = originalFetch; console.warn = originalWarn; });
