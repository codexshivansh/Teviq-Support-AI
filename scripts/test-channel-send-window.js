const assert = require('node:assert/strict');
const { createChannelMessageWorker } = require('../services/channelMessageWorker.service');
(async()=>{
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
   whatsapp:adapter,instagram:adapter,canSend:async()=>false,report:()=>{}
  });
  await denied.processEvent(saved);
  assert.equal(sends,0,'an expired plan must block a recovered answer before provider send');
  assert.deepEqual(transitions.map(x=>x.status),['needs_review']);
  assert.equal(transitions[0].details.errorCode,'channel_not_in_plan');
  transitions.length=0;
  const unavailable=createChannelMessageWorker({
   inbox:{transitionChannelMessage:async(e,status,details)=>transitions.push({status,details})},
   processMessage:async()=>{throw new Error('saved reply must not regenerate');},
   whatsapp:adapter,instagram:adapter,canSend:async()=>{throw new Error('database unavailable');},report:()=>{}
  });
  await unavailable.processEvent(saved);
  assert.equal(sends,0,'an unavailable entitlement check must fail closed');
  assert.equal(transitions[0].details.errorCode,'plan_access_unverified');
  console.log('PASS reply window and expired/unverified plan access block provider sends, including recovered replies');
 } finally { Date.now=realNow; }
})().catch(e=>{console.error(e);process.exitCode=1;});
