const assert = require('node:assert/strict');
const { runRegionalMetaGroq } = require('../services/regionalMetaGroq.service');

const brandId = 'qa-meta-regional';
const scope = { brandId, channel: 'whatsapp', state: 'enabled' };
const operationId = '817ada40-0000-4000-8000-000000000001';
const workerId = '817ada40-0000-4000-8000-000000000002';
const dispatchId = '817ada40-0000-4000-8000-000000000003';
const env = {
  NODE_ENV: 'staging', SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
  BILLING_TEST_ENABLED: 'true', AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true',
  AI_FUNDED_USAGE_ENABLED: 'true', REGIONAL_META_RUNTIME_TEST_ENABLED: 'true',
  REGIONAL_META_RUNTIME_TEST_BRAND: brandId
};
const now = Date.parse('2026-12-21T18:00:00.000Z');
const input = {
  scope, env, operation: {
    id: operationId, origin: 'customer', regionalMetaClaim: {
      brandId, channel: scope.channel, inboxId: '9007199254740993', workerId, operationId
    }
  },
  model: 'fixture', reservedTokens: 1890, globalDailyMax: 20000, completionLimit: 1024,
  isIncompleteReply: (_text, finishReason) => finishReason !== 'stop'
};
const claimed = { status: 'claimed', reservationId: operationId, dispatchId, dispatchBefore: '2026-12-21T18:00:30.000Z' };
const answer = {
  receipt: { requestId: 'req_fixtureRegional', completionId: 'chatcmpl-fixtureRegional', httpStatus: 200 },
  data: { choices: [{ message: { content: '  A verified answer.  ' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 22, completion_tokens: 3, total_tokens: 25 } }
};

function adapters({ beginValue = claimed, response = answer, result = 'settled', loseResponse, beginError, requestError } = {}) {
  const calls = { admissions: [], requests: [], settlements: [] };
  return {
    calls, now: () => now,
    async begin(params) {
      calls.admissions.push(params);
      if (beginError) throw new Error('timeout');
      return beginValue;
    },
    async request(...params) {
      calls.requests.push(params);
      if (requestError) throw new Error('timeout');
      return response;
    },
    async finalize(evidence) {
      calls.settlements.push(evidence);
      if (loseResponse && calls.settlements.length === 1) throw new Error('timeout after commit');
      return result;
    }
  };
}

async function main() {
  const good = adapters({ loseResponse: true, result: 'already_settled' });
  assert.deepEqual(await runRegionalMetaGroq(input, good), { reply: 'A verified answer.', reservationId: operationId, dispatchId });
  assert.deepEqual(good.calls.admissions, [{
    brandId, channel: scope.channel, inboxId: '9007199254740993', workerId, operationId,
    model: input.model, reservedTokens: input.reservedTokens, globalDailyMax: input.globalDailyMax
  }]);
  assert.deepEqual(good.calls.requests, [[1024, Date.parse(claimed.dispatchBefore)]]);
  assert.equal(good.calls.settlements.length, 2);
  assert.deepEqual(good.calls.settlements[0], good.calls.settlements[1]);

  for (const rejected of [
    { operation: null }, { operation: { ...input.operation, origin: 'playground' } },
    { scope: { ...scope, channel: 'widget' } }, { scope: { ...scope, state: 'paused' } },
    { env: { ...env, NODE_ENV: 'production' } }, { env: { ...env, SUPABASE_URL: 'https://wrong.example' } },
    { env: { ...env, REGIONAL_META_RUNTIME_TEST_BRAND: 'wrong' } }
  ]) {
    const mock = adapters();
    await assert.rejects(runRegionalMetaGroq({ ...input, ...rejected }, mock), { code: 'ai_trial_limit' });
    assert.deepEqual(mock.calls, { admissions: [], requests: [], settlements: [] });
  }
  for (const options of [
    { beginError: true }, { beginValue: { status: 'recover_only' } },
    { beginValue: { ...claimed, dispatchBefore: new Date(now).toISOString() } },
    { beginValue: { ...claimed, reservationId: workerId } }
  ]) {
    const mock = adapters(options);
    await assert.rejects(runRegionalMetaGroq(input, mock), { code: 'ai_trial_limit' });
    assert.equal(mock.calls.admissions.length, 1);
    assert.deepEqual(mock.calls.requests, []);
    assert.deepEqual(mock.calls.settlements, []);
  }
  for (const options of [
    { requestError: true }, { response: { ...answer, receipt: { ...answer.receipt, requestId: null } } },
    { response: { ...answer, data: { ...answer.data, usage: { ...answer.data.usage, total_tokens: 24 } } } }
  ]) {
    const mock = adapters(options);
    await assert.rejects(runRegionalMetaGroq(input, mock), { code: 'ai_trial_limit' });
    assert.equal(mock.calls.requests.length, 1);
    assert.deepEqual(mock.calls.settlements, []);
  }
  const incomplete = adapters({ response: { ...answer, data: {
    ...answer.data, choices: [{ message: { content: 'Incomplete' }, finish_reason: 'length' }]
  } } });
  await assert.rejects(runRegionalMetaGroq(input, incomplete), { code: 'ai_trial_limit' });
  assert.equal(incomplete.calls.requests.length, 1);
  assert.equal(incomplete.calls.settlements[0].reply, null);

  const held = adapters({ result: 'over_ceiling' });
  await assert.rejects(runRegionalMetaGroq(input, held), { code: 'ai_trial_limit' });
  assert.equal(held.calls.requests.length, 1);
  assert.equal(held.calls.settlements.length, 1);
  console.log('PASS regional Meta one-shot transport, ambiguity recovery, lease deadline, and no legacy fallback');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
