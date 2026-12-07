const assert=require('node:assert/strict');
const {createSubscriptionGateway}=require('../services/subscriptionGateway.service');
const {newTrialWindow,FULL_TRIAL_MS,AUTHORIZATION_WINDOW_MS}=require('../services/subscriptionBilling.service');

(async()=>{
 const requested=[];
 const gateway=createSubscriptionGateway({keyId:'rzp_test_fixture',keySecret:'fixture',fetchImpl:async(url,options)=>{
  requested.push({url,body:options.body?JSON.parse(options.body):null});
  if(url.endsWith('/subscriptions'))return {ok:true,json:async()=>({id:'sub_new',plan_id:'plan_fixture',start_at:123})};
  return {ok:true,json:async()=>({items:[
   {id:'sub_old',notes:{teviq_subscription_id:'local',teviq_attempt_no:'1'}},
   {id:'sub_new',notes:{teviq_subscription_id:'local',teviq_attempt_no:'2'}},
   {id:'sub_renewal',notes:{teviq_replacement_id:'replacement'}}
  ]})};
 }});
 const end=Date.now()+78*3600000;
 const window=newTrialWindow(Date.now());
 assert.equal(Date.parse(window.trial_ends_at)-Date.parse(window.trial_started_at),FULL_TRIAL_MS+AUTHORIZATION_WINDOW_MS);
 await gateway.create({id:'local',attempt_no:2,provider_plan_id:'plan_fixture',trial_ends_at:new Date(end).toISOString()});
 const payload=requested[0].body;
 assert.equal(payload.start_at-payload.expire_by,72*3600);
 assert.equal(payload.notes.teviq_attempt_no,'2');
 assert.equal(payload.total_count,12);
 assert.equal((await gateway.recover('local',2)).id,'sub_new');
 assert.equal((await gateway.recover('local',1)).id,'sub_old');
 await gateway.createRenewal({id:'replacement',subscription_id:'local',provider_plan_id:'plan_fixture',scheduled_start_at:new Date(end).toISOString()});
 assert.equal(requested.at(-1).body.notes.teviq_replacement_id,'replacement');
 assert.equal(requested.at(-1).body.start_at-requested.at(-1).body.expire_by,72*3600);
 assert.equal((await gateway.recoverRenewal('replacement')).id,'sub_renewal');
 await gateway.createReactivation({id:'replacement',subscription_id:'local',provider_plan_id:'plan_fixture',
  reactivation_checkout_expires_at:new Date(end).toISOString()});
 assert.equal(Object.hasOwn(requested.at(-1).body,'start_at'),false);
 assert.equal(requested.at(-1).body.expire_by,Math.floor(end/1000));

 const invoice=(n)=>({id:`inv_${n}`,subscription_id:'sub_history'});
 const offsets=[];
 const historyGateway=(getPage)=>createSubscriptionGateway({keyId:'rzp_test_fixture',keySecret:'fixture',fetchImpl:async(url)=>{
  const skip=Number(new URL(url).searchParams.get('skip'));offsets.push(skip);
  return {ok:true,json:async()=>getPage(skip)};
 }});
 const full=Array.from({length:100},(_,n)=>invoice(n));
 const history=await historyGateway(skip=>({items:skip===0?full:[invoice(100)]})).invoices('sub_history');
 assert.equal(history.items.length,101);assert.equal(history.complete,true);assert.deepEqual(offsets,[0,100]);
 assert.equal((await historyGateway(skip=>({items:skip===0?full:[]})).invoices('sub_history')).items.length,100);
 await assert.rejects(historyGateway(()=>({items:full})).invoices('sub_history'),/invoice_list_requires_review/);
 await assert.rejects(historyGateway(()=>({items:[{...invoice(1),subscription_id:'sub_other'}]})).invoices('sub_history'),/invoice_list_requires_review/);
 await assert.rejects(historyGateway(()=>({items:null})).invoices('sub_history'),/invoice_list_requires_review/);
 await assert.rejects(historyGateway(skip=>({items:Array.from({length:100},(_,n)=>invoice(skip+n))})).invoices('sub_history'),/invoice_list_requires_review/);
 console.log('PASS paginated invoice history, exact page boundary, duplicate, foreign, malformed and bounded scans');
 console.log('PASS mandate authorization window and attempt-scoped recovery');
})().catch(error=>{console.error(error);process.exitCode=1});
