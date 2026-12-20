const assert = require('node:assert/strict');
const { createChannelMessageWorker } = require('../services/channelMessageWorker.service');
const { createBillingChannelCheck } = require('../services/billingAutomationAccess.service');

async function verifyAutomatedAccess() {
  const transitions = [];
  const decisions = [];
  let runs = 0;
  let sends = 0;
  let denial;
  let modelDenied;
  let staleAfterRun;
  const scope = { brandId: 'grace-brand', channel: 'whatsapp', customerId: 'customer' };
  const event = { id: 'test', brand_id: scope.brandId, channel: scope.channel, customer_id: scope.customerId,
    account_id: 'account', event_at: new Date().toISOString(), message: 'test' };
  const adapter = { resolve: async () => ({ brandId: scope.brandId }), send: async () => {
    sends++;
    return { messages: [{ id: 'wa-accepted' }] };
  } };
  const worker = createChannelMessageWorker({
    inbox: { transitionChannelMessage: async (item, status, details) => transitions.push({ status, details }) },
    processMessage: async () => { runs++; return { reply: 'answer', limitReached: modelDenied }; },
    whatsapp: adapter, instagram: adapter,
    checkAccess: async (calledScope, starting) => {
      assert.deepEqual(calledScope, scope);
      decisions.push(starting);
      if (starting) return denial || 'allowed';
      return staleAfterRun ? 'channel_not_in_plan' : 'allowed';
    }
  });

  for (denial of ['channel_not_in_plan', 'insufficient_credit', 'daily_spending_cap', 'cycle_spending_cap']) {
    decisions.length = 0;
    await worker.processEvent(event);
    assert.deepEqual(decisions, [true]);
    assert.equal(transitions.at(-1).status, 'needs_review');
    assert.equal(transitions.at(-1).details.errorCode, denial);
    assert.equal(runs, 0);
    assert.equal(sends, 0);
  }
  denial = null;
  modelDenied = true;
  decisions.length = 0;
  await worker.processEvent(event);
  assert.deepEqual(decisions, [true]);
  assert.equal(transitions.at(-1).details.errorCode, 'ai_usage_unavailable');
  assert.equal(runs, 1);
  assert.equal(sends, 0);

  modelDenied = false;
  staleAfterRun = true;
  decisions.length = 0;
  await worker.processEvent(event);
  assert.deepEqual(decisions, [true, false]);
  assert.deepEqual(transitions.slice(-2).map(result => result.status), ['ready', 'needs_review']);
  assert.equal(sends, 0);

  staleAfterRun = false;
  decisions.length = 0;
  await worker.processEvent({ ...event, reply: 'already generated' });
  assert.deepEqual(decisions, [false]);
  assert.equal(runs, 2);
  assert.equal(sends, 1);
}

async function verifyStagingGate() {
  const calls = [];
  const db = { async rpc(name, input) {
    calls.push({ name, input });
    return { data: name === 'billing_channel_allowed' ? true : 'allowed' };
  } };
  const scope = { brandId: 'grace-brand', channel: 'instagram' };
  const env = { NODE_ENV: 'staging', SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true',
    AI_WALLET_RATE_SUBPAISE_PER_MILLION: '199000000' };
  const check = createBillingChannelCheck(db, env);
  assert.equal(await check(scope, true), 'allowed');
  assert.equal(await check(scope, false), 'allowed');
  await createBillingChannelCheck(db, { ...env, AI_FUNDED_USAGE_ENABLED: 'false' })(scope, true);
  await createBillingChannelCheck(db, { ...env, SUPABASE_URL: 'https://unrelated.supabase.co' })(scope, true);
  await assert.rejects(createBillingChannelCheck(db, { ...env, AI_WALLET_RATE_SUBPAISE_PER_MILLION: '2' })(scope, true));
  const expected = { p_brand: scope.brandId, p_channel: scope.channel };
  assert.deepEqual(calls, [
    { name: 'billing_automated_channel_access', input: { ...expected, p_minimum_subpaise: 199 } },
    { name: 'billing_automated_channel_access', input: { ...expected, p_minimum_subpaise: null } },
    { name: 'billing_channel_allowed', input: expected },
    { name: 'billing_channel_allowed', input: expected }
  ]);
}

async function verifyFundedDispatch() {
  for (const channel of ['whatsapp', 'instagram']) {
    const now = Date.now();
    for (const outcome of ['expired', 'denied', 'generated_denied', 'connection_changed', 'unavailable', 'allowed', 'no_receipt']) {
      const event = { id: 'saved', brand_id: 'brand', channel, customer_id: 'customer', account_id: 'account',
        event_at: new Date(now).toISOString(), reply: outcome === 'generated_denied' ? null : 'Saved answer' };
      const transitions = [];
      let sends = 0;
      let claims = 0;
      let lookups = 0;
      let generated = 0;
      const adapter = {
        resolve: async () => {
          lookups++;
          return { brandId: lookups === 2 && outcome === 'connection_changed' ? 'different-brand' : 'brand', lookup: lookups };
        },
        send: async (message, connection, reply) => {
          assert.equal(message, event);
          assert.equal(reply, event.reply);
          assert.equal(connection.lookup, 2);
          sends++;
          if (outcome === 'no_receipt') return {};
          return channel === 'whatsapp' ? { messages: [{ id: 'wa-accepted' }] } : { message_id: 'ig-accepted' };
        }
      };
      const worker = createChannelMessageWorker({
        fundedDispatch: true, whatsapp: adapter, instagram: adapter, report: () => {},
        processMessage: async () => { generated++; return { reply: 'Newly generated answer' }; },
        checkAccess: async (_scope, starting) => { assert.equal(starting, true); return 'allowed'; },
        inbox: {
          authorizeFundedChannelSend: async message => {
            assert.equal(message, event);
            claims++;
            if (outcome === 'unavailable') throw new Error('Database response unavailable');
            if (outcome === 'denied' || outcome === 'generated_denied') return null;
            return new Date(outcome === 'expired' ? now - 1 : Date.now() + 1000).toISOString();
          },
          transitionChannelMessage: async (_message, status, details) => transitions.push({ status, details })
        }
      });
      await worker.processEvent(event);
      assert.equal(claims, outcome === 'connection_changed' ? 0 : 1);
      assert.equal(sends, ['allowed', 'no_receipt'].includes(outcome) ? 1 : 0);
      assert.equal(generated, outcome === 'generated_denied' ? 1 : 0);
      if (outcome === 'allowed') assert.equal(transitions.at(-1)?.status, 'sent');
      if (outcome === 'no_receipt') assert.deepEqual(transitions, [
        { status: 'needs_review', details: { errorCode: 'processing_or_delivery_uncertain' } }
      ]);
      if (outcome === 'denied') assert.deepEqual(transitions, []);
      if (outcome === 'generated_denied') assert.deepEqual(transitions, [{ status: 'ready', details: { reply: 'Newly generated answer' } }]);
      if (outcome === 'expired') assert.equal(transitions.at(-1)?.details.errorCode, 'dispatch_deadline_expired');
      if (outcome === 'connection_changed') assert.equal(transitions.at(-1)?.details.errorCode, 'connection_changed');
      if (outcome === 'unavailable') assert.equal(transitions.at(-1)?.details.errorCode, 'processing_or_delivery_uncertain');
    }
  }
}

async function verifyPlatformRetryDispatch() {
  const event = { id: 'retry', brand_id: 'brand', channel: 'instagram', customer_id: 'customer', account_id: 'account',
    event_at: new Date().toISOString(), reply: 'Saved answer', platform_retry_scope_id: 'original-grant' };
  for (const fundedDispatch of [true, false]) {
    for (const platformRetryEnabled of [true, false]) {
      let authorizationCalls=0;
      let sends=0;
      const adapter={
        resolve: async () => ({ brandId: 'brand' }),
        send: async () => { sends++; return { message_id: 'ig-platform-retry' }; }
      };
      const worker=createChannelMessageWorker({
        fundedDispatch, platformRetryEnabled, whatsapp: adapter, instagram: adapter,
        checkAccess: async () => 'allowed',
        processMessage: async () => { throw new Error('The saved platform retry must not regenerate'); },
        inbox: {
          authorizePlatformRetrySend: async (received, policy) => {
            assert.equal(received,event);
            assert.deepEqual(policy,{fundedDispatch,platformRetryEnabled});
            authorizationCalls++;
            return platformRetryEnabled ? new Date(Date.now()+1000).toISOString() : null;
          },
          transitionChannelMessage: async (_event, action) => assert.equal(action,'sent')
        }
      });
      await worker.processEvent(event);
      assert.equal(authorizationCalls,1);
      assert.equal(sends,platformRetryEnabled?1:0);
    }
  }
}

(async()=>{
 await verifyAutomatedAccess();
 await verifyStagingGate();
 await verifyFundedDispatch();
 await verifyPlatformRetryDispatch();
 const realNow=Date.now; const start=realNow(); let now=start; let sends=0; const transitions=[];
 Date.now=()=>now;
 try {
  const event={id:'test',brand_id:'brand',channel:'instagram',customer_id:'customer',account_id:'account',event_at:new Date(start-23*60*60*1000+1000).toISOString(),message:'hello'};
  const adapter={resolve:async()=>({brandId:'brand'}),send:async()=>{sends++;return {message_id:'sent'};}};
  const worker=createChannelMessageWorker({
   inbox:{transitionChannelMessage:async(e,status,details)=>transitions.push({status,details})},
   processMessage:async()=>{now+=2000;return {reply:'answer'};},whatsapp:adapter,instagram:adapter,report:()=>{}
  });
  await worker.processEvent(event);
  assert.equal(sends,0);
  assert.deepEqual(transitions.map(x=>x.status),['ready','needs_review']);
  assert.equal(transitions[1].details.errorCode,'reply_window_requires_review');
  now=start;
  const saved={...event,id:'saved',event_at:new Date(start).toISOString(),reply:'saved answer'};
  transitions.length=0;
  const denied=createChannelMessageWorker({
   inbox:{transitionChannelMessage:async(e,status,details)=>transitions.push({status,details})},
   processMessage:async()=>{throw new Error('saved reply must not regenerate');},
   whatsapp:adapter,instagram:adapter,checkAccess:async()=> 'channel_not_in_plan',report:()=>{}
  });
  await denied.processEvent(saved);
  assert.equal(sends,0,'an expired plan must block a recovered answer before provider send');
  assert.deepEqual(transitions.map(x=>x.status),['needs_review']);
  assert.equal(transitions[0].details.errorCode,'channel_not_in_plan');
  transitions.length=0;
  const unavailable=createChannelMessageWorker({
   inbox:{transitionChannelMessage:async(e,status,details)=>transitions.push({status,details})},
   processMessage:async()=>{throw new Error('saved reply must not regenerate');},
   whatsapp:adapter,instagram:adapter,checkAccess:async()=>{throw new Error('database unavailable');},report:()=>{}
  });
  await unavailable.processEvent(saved);
  assert.equal(sends,0,'an unavailable entitlement check must fail closed');
  assert.equal(transitions[0].details.errorCode,'plan_access_unverified');
  console.log('PASS reply window, staged funded grace access before generation and fresh entitlement before send');
 } finally { Date.now=realNow; }
})().catch(e=>{console.error(e);process.exitCode=1;});
