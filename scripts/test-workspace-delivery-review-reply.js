const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { dispatchWorkspaceManualReply } = require('../services/workspaceManualReply.service');
const { requireBillingChannel } = require('../middleware/billingChannel.middleware');

async function main() {
  const env = {
    NODE_ENV: 'test',
    WORKSPACE_TEAM_STAGING_ENABLED: 'true',
    WORKSPACE_MANUAL_REPLY_RESERVATIONS_ENABLED: 'true',
    SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    WORKSPACE_MANUAL_REPLY_HASH_KEY: 'fixture-review-reply-key-not-a-secret'
  };
  for (const channel of ['whatsapp', 'instagram']) {
    const attempts = [];
    let dispatches = 0;
    let status = 'claimed';
    const reviewEventId = '9007199254740993';
    const requestId = randomUUID();
    const dependencies = {
      env,
      connect: () => ({
        async rpc(name, args) {
          attempts.push({ name, args });
          if (name === 'finish_workspace_manual_reply') {
            assert.equal(args.p_request, requestId);
            assert.equal(args.p_message_id, 'fixture-receipt');
            return { data: true };
          }
          assert.equal(name, 'claim_workspace_delivery_review_reply');
          assert.equal(args.p_event, reviewEventId);
          assert.equal(args.p_account, 'fixture-provider-account');
          assert.equal(args.p_channel, channel);
          assert.equal(args.p_actor, 'fixture-manager');
          assert.match(args.p_content_hash, /^[a-f0-9]{64}$/);
          return { data: { status, messageId: 'fixture-receipt' } };
        }
      })
    };
    const input = {
      brandId: 'fixture-brand', channel, customerId: 'fixture-customer', actorId: 'fixture-manager',
      requestId, reviewEventId, reviewAccountId: 'fixture-provider-account', text: 'Synthetic manual reply.',
      async send() { dispatches++; return { id: 'fixture-receipt' }; },
      messageIdFrom: result => result.id
    };

    await assert.rejects(dispatchWorkspaceManualReply({
      ...input, reviewEventId: '9999999999999999999'
    }, dependencies), { code: 'invalid_reply_request', statusCode: 400 });
    assert.equal(attempts.length, 0);
    assert.equal((await dispatchWorkspaceManualReply(input, dependencies)).replayed, false);
    status = 'accepted';
    const reloaded = await dispatchWorkspaceManualReply({ ...input, requestId: randomUUID() }, dependencies);
    assert.deepEqual(reloaded, { replayed: true, messageId: 'fixture-receipt' });
    status = 'review_reply_already_attempted';
    await assert.rejects(dispatchWorkspaceManualReply(input, dependencies), {
      code: 'review_reply_already_attempted', statusCode: 409
    });
    assert.equal(dispatches, 1);
  }
  console.log('PASS delivery review uses its exact event ID and sends once across accepted replay');
  await verifyIndiaMetaManualReply(env);
}

async function verifyIndiaMetaManualReply(baseEnv) {
  const brandId = 'teviq-billing-qa-7c1dd417ec11';
  const env = {
    ...baseEnv,
    NODE_ENV: 'staging',
    SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    ISOLATED_TEST_SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    PRODUCTION_SUPABASE_URL: 'https://different-project.supabase.co',
    BILLING_TEST_ENABLED: 'false',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_BRAND: brandId,
    REGIONAL_META_RUNTIME_TEST_ENABLED: 'true',
    REGIONAL_META_RUNTIME_TEST_BRAND: brandId,
    REGIONAL_INR_META_QA_RUNTIME_TEST_ENABLED: 'true',
    AI_TRIAL_METERING_ENABLED: 'true',
    AI_WALLET_FOUNDATION_ENABLED: 'true',
    AI_FUNDED_USAGE_ENABLED: 'true'
  };
  const originalEnv = process.env;
  const gate = requireBillingChannel('whatsapp', { manualReply: true });
  const response = { status(code) { assert.equal(code, 503); return this; }, json() {} };
  const req = { params: {}, body: { brandId } };
  try {
    process.env = { ...originalEnv, ...env };
    await gate(req, { status() { assert.fail('reviewed QA request was denied before scoped RPC'); } }, () => {});
    process.env.WORKSPACE_MANUAL_REPLY_RESERVATIONS_ENABLED = 'false';
    await gate(req, response, () => assert.fail('QA must not reach the unreserved direct send'));
    process.env.BILLING_TEST_ENABLED = 'true';
    await gate(req, response, () => assert.fail('mixed payment gates must fail closed'));
  } finally {
    process.env = originalEnv;
  }

  for (const channel of ['whatsapp', 'instagram']) {
    const calls = [];
    const reviewEventId = channel === 'instagram' ? '9007199254740993' : undefined;
    let sends = 0;
    let signedPaid = true;
    let permit = new Date(Date.now() + 10_000).toISOString();
    let finishMessageId = 'provider-receipt';
    let reserveStatus = 'claimed';
    const input = { brandId, channel, customerId: 'fixture-customer', actorId: 'fixture-actor',
      requestId: randomUUID(), reviewEventId, reviewAccountId: 'fixture-provider-account', text: 'QA synthetic message',
      async send() { sends++; return { id: 'provider-receipt' }; }, messageIdFrom: result => result.id };
    const dependency = { env, connect: () => ({ async rpc(name, args) {
      calls.push(name);
      if (name === 'finish_workspace_manual_reply') {
        assert.equal(args.p_message_id, finishMessageId);
        return { data: true };
      }
      assert.equal(args.p_brand, brandId);
      assert.equal(args.p_channel, channel);
      assert.equal(args.p_account, input.reviewAccountId);
      if (name === 'claim_india_qa_meta_manual_reply') {
        assert.equal(args.p_event, reviewEventId ?? null);
        return { data: signedPaid ? { status: reserveStatus, messageId: 'provider-receipt' } : null };
      }
      assert.equal(name, 'authorize_india_qa_meta_manual_reply_send');
      return { data: permit };
    } }) };
    await dispatchWorkspaceManualReply(input, dependency);
    assert.deepEqual(calls.splice(0), ['claim_india_qa_meta_manual_reply', 'authorize_india_qa_meta_manual_reply_send', 'finish_workspace_manual_reply']);
    reserveStatus = 'accepted';
    assert.equal((await dispatchWorkspaceManualReply(input, dependency)).replayed, true);
    assert.deepEqual(calls.splice(0), ['claim_india_qa_meta_manual_reply']);
    signedPaid = false;
    await assert.rejects(dispatchWorkspaceManualReply(input, dependency), { code: 'workspace_access_denied' });
    assert.deepEqual(calls.splice(0), ['claim_india_qa_meta_manual_reply']);
    for (const revokedOrExpired of [null, new Date(Date.now() - 1).toISOString()]) {
      signedPaid = true;
      reserveStatus = 'claimed';
      permit = revokedOrExpired;
      finishMessageId = null;
      await assert.rejects(dispatchWorkspaceManualReply(input, dependency), { code: 'reply_reservation_unavailable' });
      assert.deepEqual(calls.splice(0), ['claim_india_qa_meta_manual_reply', 'authorize_india_qa_meta_manual_reply_send', 'finish_workspace_manual_reply']);
    }
    await assert.rejects(dispatchWorkspaceManualReply(input, { ...dependency,
      env: { ...env, BILLING_TEST_ENABLED: 'true' } }), { code: 'reply_reservation_unavailable' });
    assert.equal(calls.length, 0);
    assert.equal(sends, 1);
  }
  console.log('PASS India Meta human takeover requires scoped signed paid reservation and current one-shot send authority');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
