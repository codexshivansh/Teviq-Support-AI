const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { dispatchWorkspaceManualReply } = require('../services/workspaceManualReply.service');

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
}

main().catch(error => { console.error(error); process.exitCode = 1; });
