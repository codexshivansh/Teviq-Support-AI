const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const express = require('express');
const { createIsolatedWebsiteQaRouter } = require('../controllers/isolatedWebsiteQa.controller');
const { runWebsiteQaGroq } = require('../services/regionalWebsiteQa.service');

const database = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const origin = 'https://teviq-in-git-staging-teviq-ai.vercel.app';
const brandId = 'teviq-billing-qa-aaaaaaaaaaaa';
const env = { NODE_ENV: 'staging', SUPABASE_URL: database, ISOLATED_TEST_SUPABASE_URL: database,
  PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-fixture', GROQ_API_KEY: 'fixture-only',
  WIDGET_SESSION_SECRET: 'test widget key only and not the issuer key', BILLING_TEST_ENABLED: 'false', QA_WEBSITE_RELAY_STAGING_ENABLED: 'true',
  QA_WEBSITE_RELAY_BRAND: brandId, QA_WEBSITE_RELAY_INSTALLATION_ID: randomUUID(),
  QA_WEBSITE_RELAY_REVISION: '1', QA_WEBSITE_RELAY_KEY_ID: 'key-qa', QA_WEBSITE_RELAY_SECRET: 'ab'.repeat(32),
  AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true' };
const model = 'openai/gpt-oss-20b';
const day = '2026-12-26';

function sign(raw) {
  return createHmac('sha256', Buffer.from(env.QA_WEBSITE_RELAY_SECRET, 'hex'))
    .update('teviq-website-qa-relay-v1\n').update(raw).digest('hex');
}

async function main() {
  assert.doesNotThrow(() => createIsolatedWebsiteQaRouter());
  process.env.WIDGET_SESSION_SECRET = 'test widget key only and not the issuer key';
  const request = { version: 1, issuerId: 'teviq-website-qa-issuer', keyId: 'key-qa', brandId,
    installationId: env.QA_WEBSITE_RELAY_INSTALLATION_ID, revision: 1, origin,
    conversationId: randomUUID(), requestId: randomUUID(), issuedAt: Date.now(), message: 'What is the returns policy?' };
  let tokens, replay, bound;
  const operationId = randomUUID();
  const dispatchId = randomUUID();
  const body = { source: 'groq', reply: 'The approved return window is seven days.' };
  let modelCalls = 0;
  let attempts = 0;
  let cache = null;
  const calls = [];
  const app = express();
  app.use(express.json({ verify: (req, _res, raw) => { req.rawBody = raw; } }));
  app.use(createIsolatedWebsiteQaRouter({ env,
    authenticate: (req, res, next) => {
      if (!req.get('authorization')) return res.sendStatus(401);
      req.auth = { userId: req.get('authorization'), sessionType: 'clerk' };
      return next();
    },
    connect: () => async (name, args) => {
      if (name === 'read_isolated_website_qa_usage') return args.p_actor === 'test-owner' ?
        { from: day, to: day, consumedCredits: '0.045', matchedCredits: '0.045',
          aiConversations: 1, aiReplies: 1, averageCredits: null, sampleStatus: 'insufficient', privateCost: 123 } : null;
      calls.push(name);
      assert.equal(args.p_brand, brandId);
      if (name === 'claim_isolated_website_qa_operation') {
        if (!tokens) tokens = args.p_session;
        else assert.equal(args.p_session, tokens);
        if (replay) assert.deepEqual(args, bound);
        bound = args;
        assert.match(args.p_fingerprint, /^[0-9a-f]{64}$/);
        return { state: replay ? 'recover_only' : 'started', id: operationId };
      }
      assert.equal(args.p_operation, operationId);
      if (name === 'begin_isolated_website_qa_call') return {
        status: 'claimed', dispatchBefore: new Date(Date.now() + 30_000).toISOString(), reservationId: operationId, dispatchId
      };
      if (name === 'finish_isolated_website_qa_call') {
        attempts += 1;
        assert.equal(args.p_request, 'req_abcdefgh');
        assert.equal(args.p_total, 45);
        assert.equal(args.p_reply, body.reply);
        if (attempts === 1) throw new Error('synthetic transport interrupted receipt response');
        return { receiptState: 'already_recorded', replyState: 'already_bound', settlementState: 'already_settled' };
      }
      if (name === 'publish_isolated_website_qa_reply') {
        assert.equal(args.p_reply, body.reply);
        cache = { state: 'completed', status: 200, body, deliverBefore: new Date(Date.now() + 30_000).toISOString() };
        return 'published';
      }
      assert.equal(name, 'read_isolated_website_qa_reply');
      return cache;
    },
    handleMessage: async ({ regionalWebsiteQa }) => {
      const proof = await runWebsiteQaGroq({ lane: regionalWebsiteQa, operation: { id: operationId }, model,
        reservedTokens: 1400, globalDailyMax: 100000, completionLimit: 1024, isIncompleteReply: () => false }, async () => {
        modelCalls += 1;
        return { data: { usage: { prompt_tokens: 25, completion_tokens: 20, total_tokens: 45 },
          choices: [{ message: { content: body.reply }, finish_reason: 'stop' }] },
          receipt: { httpStatus: 200, requestId: 'req_abcdefgh', completionId: 'chatcmpl-abcdefgh', responseModel: model } };
      });
      return { reply: proof, source: 'groq' };
    }
  }));
  const server = app.listen(0, '127.0.0.1');
  const raw = JSON.stringify(request);
  const send = (value = raw, signature = sign(value)) => fetch(`http://127.0.0.1:${server.address().port}/reply`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Teviq-Website-Signature': signature }, body: value
  });
  try {
    await require('node:events').once(server, 'listening');
    env.QA_WEBSITE_RELAY_STAGING_ENABLED = 'false';
    assert.equal((await send()).status, 404);
    env.QA_WEBSITE_RELAY_STAGING_ENABLED = 'true';
    env.BILLING_TEST_ENABLED = 'true';
    assert.equal((await send()).status, 404);
    env.BILLING_TEST_ENABLED = 'false';
    const productionDatabase = env.PRODUCTION_SUPABASE_URL;
    env.PRODUCTION_SUPABASE_URL = database;
    assert.equal((await send()).status, 404);
    const usageUrl = `http://127.0.0.1:${server.address().port}/usage/${brandId}?from=${day}&to=${day}`;
    assert.equal((await fetch(usageUrl, { headers: { authorization: 'test-owner' } })).status, 404);
    env.PRODUCTION_SUPABASE_URL = '';
    assert.equal((await send()).status, 404);
    env.PRODUCTION_SUPABASE_URL = productionDatabase;
    assert.equal((await send(raw, '')).status, 403);
    assert.equal((await send(raw.replace('returns', 'delivery'), sign(raw))).status, 403);
    for (const wrong of [{ brandId: 'teviq-billing-qa-bbbbbbbbbbbb' }, { origin: 'https://other.example' },
      { keyId: 'other' }, { issuedAt: Date.now() - 90001 }, { revision: 2 }]) {
      assert.equal((await send(JSON.stringify({ ...request, ...wrong }))).status, 403);
    }
    assert.deepEqual(await (await send()).json(), { ...body, requestId: request.requestId });
    replay = true;
    assert.deepEqual(await (await send()).json(), { ...body, requestId: request.requestId });
    assert.equal(modelCalls, 1);
    assert.equal(calls.filter(action => action === 'begin_isolated_website_qa_call').length, 1);
    assert.equal(calls.filter(action => action === 'finish_isolated_website_qa_call').length, 2);
    const url = `http://127.0.0.1:${server.address().port}/usage/${brandId}?from=${day}&to=${day}`;
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await fetch(url, { headers: { authorization: 'foreign' } })).status, 403);
    const report = await (await fetch(url, { headers: { authorization: 'test-owner' } })).json();
    assert.equal(report.sampleStatus, 'insufficient');
    assert.equal(report.averageCredits, null);
    assert.equal(report.matchedCredits, '0.045');
    assert.equal(Object.hasOwn(report, 'privateCost'), false);

    let finalizes = 0;
    let inferred = 0;
    const lane = { call: async name => {
      if (name !== 'begin_isolated_website_qa_call') finalizes += 1;
      return { status: 'claimed', reservationId: operationId, dispatchId,
        dispatchBefore: new Date(Date.now() + 2000).toISOString() };
    } };
    await assert.rejects(runWebsiteQaGroq({ lane, operation: { id: operationId }, model,
      reservedTokens: 1400, globalDailyMax: 100000, completionLimit: 1024 }, async () => {
      inferred += 1;
      throw Object.assign(new Error('provider rate-limited fixture'), { httpStatus: 429 });
    }), { code: 'ai_trial_limit' });
    assert.equal(inferred, 1);
    assert.equal(finalizes, 0);
    assert.equal(lane.proof, undefined);
    console.log('PASS default-off scoped Website authentication, exact signed payload, relay replay, once-only inference, immutable receipt retries and private credits report.');
  } finally {
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
