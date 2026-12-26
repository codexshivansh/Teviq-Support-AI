const assert = require('node:assert/strict');
const { callGroq } = require('../services/ai.service');
const { createChannelMessageWorker } = require('../services/channelMessageWorker.service');
const regional = require('../services/regionalMetaGroq.service');
const { claimChannelMessage } = require('../services/channelMessageInbox.service');

const brandId = 'qa-regional-meta';
const syntheticIndiaQa = 'teviq-billing-qa-7c1dd417ec11';
const worker = '7220347c-0000-4000-8000-000000000001';
const operation = '7220347c-0000-4000-8000-000000000002';
const dispatch = '7220347c-0000-4000-8000-000000000003';
const event = {
  id: '9007199254740993', brand_id: brandId, channel: 'whatsapp', account_id: 'account',
  customer_id: 'customer', message: 'question', event_at: new Date().toISOString(),
  worker_id: worker, reply_operation_id: operation
};
const route = {
  brandId, contractRequestId: '7220347c-0000-4000-8000-000000000004', currency: 'USD', state: 'enabled'
};
const reply = 'A verified answer.';
const originalFetch = global.fetch;
Object.assign(process.env, {
  NODE_ENV: 'staging', SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'fixture', GROQ_API_KEY: 'fixture', BILLING_TEST_ENABLED: 'true',
  AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true',
  REGIONAL_META_RUNTIME_TEST_ENABLED: 'true', REGIONAL_META_RUNTIME_TEST_BRAND: brandId
});

function fixture({ loseDispatch, loseFinalize, loseSend, mutateReply, denySend, paused, scopeMissing, missingFunding,
  qaOnly = false, workspace = brandId, currency = qaOnly ? 'INR' : 'USD', channel = 'whatsapp' } = {}) {
  const calls = [];
  const resolutions = [];
  const selectedRoute = { ...route, brandId: workspace, currency };
  const json = value => ({ ok: true, async text() { return JSON.stringify(value); } });
  global.fetch = async (raw, options) => {
    const url = new URL(raw);
    const args = JSON.parse(options.body);
    if (url.hostname === 'api.groq.com') {
      calls.push('groq');
      assert.equal(options.redirect, 'error');
      return { ok: true, status: 200, async json() {
        return {
          id: 'chatcmpl-regionalWorker', x_groq: { id: 'req_regionalWorker' },
          choices: [{ message: { content: reply }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 }
        };
      } };
    }

    assert.equal(args.p_brand, workspace);
    const method = url.pathname.split('/').pop();
    calls.push(method);
    switch (method) {
      case 'read_staged_regional_meta_route':
        return json(scopeMissing ? null : paused ? { ...selectedRoute, state: 'paused' } : selectedRoute);
      case 'begin_staged_regional_meta_call':
        assert.equal(args.p_inbox, event.id);
        assert.equal(args.p_worker, worker);
        assert.equal(args.p_channel, channel);
        if (loseDispatch) throw new Error('First claim response lost');
        if (missingFunding) return json({ status: 'routing_unavailable' });
        return json({ status: 'claimed', reservationId: operation, dispatchId: dispatch,
          dispatchBefore: new Date(Date.now() + 30_000).toISOString() });
      case 'finalize_staged_regional_meta_call':
        assert.equal(args.p_dispatch, dispatch);
        assert.equal(args.p_total, 49);
        assert.equal(args.p_reply, reply);
        if (loseFinalize && calls.filter(call => call === method).length === 1) throw new Error('Receipt response lost');
        return json(loseFinalize ? 'already_settled' : 'settled');
      case 'publish_staged_regional_meta_reply':
        assert.equal(args.p_dispatch, dispatch);
        assert.equal(args.p_reply, reply);
        return json('published');
      case 'claim_staged_regional_meta_send':
        assert.equal(args.p_inbox, event.id);
        assert.equal(args.p_operation, operation);
        return json(denySend ? { status: 'send_unavailable' } :
          { status: 'claimed', reply, sendBefore: new Date(Date.now() + 30_000).toISOString() });
      default:
        throw new Error('Unexpected legacy method ' + method);
    }
  };

  const runner = createChannelMessageWorker({
    regional, regionalQaOnly: qaOnly, fundedDispatch: !qaOnly,
    checkAccess: async () => assert.fail('Legacy INR access must remain unused for the designated regional workspace'),
    inbox: {
      async claimChannelMessage(_workerId, options) {
        calls.push('claim');
        assert.equal(options.regionalQaOnly, qaOnly);
        return null;
      },
      async transitionChannelMessage(_event, status, detail) {
        calls.push(status);
        assert.notEqual(status, 'ready');
        if (status === 'sent') assert.equal(detail.providerMessageId, 'synthetic-meta-receipt');
      }
    },
    async processMessage({ brandId, channel, replyOperationId, regionalMetaClaim }) {
      const response = await callGroq('A test prompt', {
        brandId, channel, operation: { id: replyOperationId, origin: 'customer', regionalMetaClaim }
      });
      return { reply: mutateReply ? 'A different answer.' : response };
    },
    whatsapp: adapter(), instagram: adapter(), report() {}
  });
  function adapter() {
    return {
      async resolve(account) { resolutions.push(account); return { brandId: workspace }; },
      async send(_event, _connection, text) {
        calls.push('meta');
        assert.equal(text, reply);
        if (loseSend) throw new Error('Send response lost');
        return { message_id: 'synthetic-meta-receipt' };
      }
    };
  }
  return { worker: runner, calls, resolutions, event: { ...event, brand_id: workspace, channel } };
}

async function main() {
  const good = fixture({ loseFinalize: true });
  await good.worker.processEvent(good.event);
  assert.deepEqual(good.calls, [
    'read_staged_regional_meta_route', 'read_staged_regional_meta_route', 'begin_staged_regional_meta_call',
    'groq', 'finalize_staged_regional_meta_call', 'finalize_staged_regional_meta_call',
    'publish_staged_regional_meta_reply', 'claim_staged_regional_meta_send', 'meta', 'sent'
  ]);

  for (const scenario of [{ loseDispatch: true }, { mutateReply: true }, { denySend: true }, { paused: true }]) {
    const sample = fixture(scenario);
    await sample.worker.processEvent(sample.event);
    assert.equal(sample.calls.at(-1), 'needs_review');
    assert.ok(!sample.calls.includes('meta'));
    if (scenario.loseDispatch || scenario.paused) assert.ok(!sample.calls.includes('groq'));
    if (scenario.mutateReply) assert.ok(!sample.calls.includes('publish_staged_regional_meta_reply'));
  }

  const uncertain = fixture({ loseSend: true, channel: 'instagram' });
  await uncertain.worker.processEvent(uncertain.event);
  assert.equal(uncertain.calls.filter(call => call === 'groq').length, 1);
  assert.equal(uncertain.calls.filter(call => call === 'meta').length, 1);
  assert.equal(uncertain.calls.at(-1), 'needs_review');

  const recovered = fixture({ denySend: true });
  await recovered.worker.processEvent({ ...event, reply });
  assert.deepEqual(recovered.calls, ['read_staged_regional_meta_route', 'claim_staged_regional_meta_send', 'needs_review']);

  const direct = fixture();
  await assert.rejects(callGroq('question', { brandId, channel: 'widget' }), { code: 'ai_trial_limit' });
  assert.deepEqual(direct.calls, ['read_staged_regional_meta_route']);
  const env = {
    BILLING_TEST_ENABLED: 'false',
    ISOLATED_TEST_SUPABASE_URL: process.env.SUPABASE_URL,
    PRODUCTION_SUPABASE_URL: 'https://other-project.supabase.co',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    WORKSPACE_TEAM_STAGING_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_BRAND: syntheticIndiaQa,
    REGIONAL_META_RUNTIME_TEST_ENABLED: 'true',
    REGIONAL_META_RUNTIME_TEST_BRAND: syntheticIndiaQa,
    REGIONAL_INR_META_QA_RUNTIME_TEST_ENABLED: 'true'
  };
  Object.assign(process.env, env);
  for (const channel of ['whatsapp', 'instagram']) {
    const scoped = fixture({ qaOnly: true, workspace: syntheticIndiaQa, channel });
    await scoped.worker.processEvent(scoped.event);
    assert.deepEqual(scoped.calls, [
      'read_staged_regional_meta_route', 'read_staged_regional_meta_route', 'begin_staged_regional_meta_call',
      'groq', 'finalize_staged_regional_meta_call', 'publish_staged_regional_meta_reply',
      'claim_staged_regional_meta_send', 'meta', 'sent'
    ]);
  }

  const foreign = fixture({ qaOnly: true });
  await foreign.worker.processEvent(foreign.event);
  assert.deepEqual(foreign.calls, ['needs_review']);
  assert.deepEqual(foreign.resolutions, [], 'foreign events must not even resolve or send through a connection');

  for (const scenario of [{ scopeMissing: true }, { paused: true }, { currency: 'USD' }, { missingFunding: true }]) {
    const sample = fixture({ qaOnly: true, workspace: syntheticIndiaQa, ...scenario });
    await sample.worker.processEvent(sample.event);
    assert.equal(sample.calls.at(-1), 'needs_review');
    assert.ok(!sample.calls.includes('groq'));
    assert.ok(!sample.calls.includes('meta'));
  }

  for (const patch of [
    { REGIONAL_INR_META_QA_RUNTIME_TEST_ENABLED: 'false' },
    { BILLING_TEST_ENABLED: 'true' },
    { BILLING_TEST_ENABLED: '' },
    { REGIONAL_META_RUNTIME_TEST_ENABLED: 'false' },
    { REGIONAL_CREDIT_CONTRACT_TEST_BRAND: 'other-tenant' },
    { REGIONAL_META_RUNTIME_TEST_BRAND: 'other-tenant' },
    { SUPABASE_URL: 'https://other-project.supabase.co' },
    { NODE_ENV: 'production' }
  ]) {
    assert.equal(regional.isReadyRegionalMetaTarget(syntheticIndiaQa, { ...process.env, ...patch }), false);
  }
  for (const patch of [
    { BILLING_TEST_ENABLED: 'true' },
    { REGIONAL_META_RUNTIME_TEST_ENABLED: 'false' }
  ]) {
    Object.assign(process.env, env, patch);
    const sample = fixture({ qaOnly: true, workspace: syntheticIndiaQa });
    await sample.worker.drain();
    assert.deepEqual(sample.calls, [], 'an invalid QA gate must not call the unscoped or scoped claim');
    await sample.worker.processEvent(sample.event);
    assert.deepEqual(sample.calls, ['needs_review']);
    assert.deepEqual(sample.resolutions, []);
  }
  Object.assign(process.env, env);
  const optedIn = fixture({ qaOnly: true, workspace: syntheticIndiaQa });
  await optedIn.worker.drain();
  assert.deepEqual(optedIn.calls, ['claim']);
  const claimPaths = [];
  global.fetch = async url => {
    const path = new URL(url).pathname;
    claimPaths.push(path);
    return { ok: true, text: async () => '[]' };
  };
  await claimChannelMessage(worker, { regionalQaOnly: true });
  await claimChannelMessage(worker);
  assert.deepEqual(claimPaths, [
    '/rest/v1/rpc/claim_india_qa_channel_message', '/rest/v1/rpc/claim_channel_message'
  ]);
  console.log('PASS fixed India QA Meta worker keeps legacy payments off, requires enrolled funding, and denies foreign workspaces');
  console.log('PASS normal worker regional transport and exact send routing, with no legacy fallback or duplicate provider calls');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { global.fetch = originalFetch; });
