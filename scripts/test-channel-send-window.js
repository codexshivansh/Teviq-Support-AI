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
  const adapter = { resolve: async () => ({ brandId: scope.brandId }), send: async () => { sends++; } };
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

(async()=>{
 await verifyAutomatedAccess();
 await verifyStagingGate();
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
