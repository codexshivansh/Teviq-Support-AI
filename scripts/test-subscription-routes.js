const assert=require('node:assert/strict');const express=require('express');
const metadata=require('../services/clerkMetadata.service');metadata.getUserPublicMetadata=async()=>({brandId:'client'});
const service=require('../services/subscriptionBilling.service');
const state={id:'local',brand_id:'client',owner_user_id:'owner',plan_version:'starter-test-v1',attempt_no:1,provider_subscription_id:'sub_fixture',provider_plan_id:'plan_fixture',provider_status:'authenticated',trial_ends_at:new Date(Date.now()+86400000).toISOString(),amount_paise:99900,features:['widget'],cancel_requested_at:null,cancelled_at:null,last_checked_at:null,access_started_at:null,paid_until:null};
let failCancel=true,failCreate=false,cancelCount=0,createCount=0,trialGrantCount=0,hasSubscription=true,hasClaim=true,invoiceItems=[],invoiceHistoryComplete=true,paymentDetails={},paymentDetailsById={},appliedStarts=[],rejectPaymentStart=null;
let rejectRenewalAfterCancel=false,trialStatus='available';
let rejectFirstChargeTime=false;
const fundedReconciliationRpcs=[];
let unpostedRefund=null, quotePaymentPeriod=null, quoteUsageCycle=null, cancelledByProvider=null, cancelReadbackOverride=null;
const renewalObservations=[];
let beforeStatusWrite;
const db={from(table){const filters=[];let patch;const query={select(){return this;},eq(k,v){filters.push([k,v]);return this;},is(k,v){filters.push([k,v]);return this;},update(v){patch=v;return this;},single(){return this;},maybeSingle(){return this;},limit(){return this;},then(resolve){if(table==='billing_unposted_subscription_refunds'){const matches=unpostedRefund&&filters.every(([k,v])=>unpostedRefund[k]===v);return Promise.resolve({data:matches?unpostedRefund:null,error:null}).then(resolve);}if(table==='ai_usage_cycles'){const matches=quoteUsageCycle&&filters.every(([k,v])=>quoteUsageCycle[k]===v);return Promise.resolve({data:matches?quoteUsageCycle:null,error:null}).then(resolve);}if(table==='billing_subscription_payments'){const matches=quotePaymentPeriod&&filters.every(([k,v])=>quotePaymentPeriod[k]===v);return Promise.resolve({data:matches?quotePaymentPeriod:null,error:null}).then(resolve);}if(table==='billing_subscriptions'&&patch?.last_checked_at)beforeStatusWrite?.();const matches=filters.every(([k,v])=>state[k]===v)&&(table!=='billing_subscriptions'||hasSubscription)&&(table!=='client_workspace_owners'||hasClaim);if(matches&&patch)Object.assign(state,patch);return Promise.resolve({data:matches?{...state}:null,error:null}).then(resolve);}};return query;},rpc:async(name,args)=>{if(name==='workspace_retention_preview'){return {data:args.p_brand==='client'&&args.p_owner==='owner'?{status:'retained',retainUntil:'2027-03-18T00:00:00Z'}:null,error:null};}if(name==='record_billing_renewal_observation'){renewalObservations.push(args);return {data:true,error:null};}if(name==='verified_business_trial_status'){assert.equal(args.p_brand,'client');return {data:args.p_owner===state.owner_user_id?trialStatus:'unavailable',error:null};}if(name==='request_subscription_cancellation'){if(!hasSubscription||state.brand_id!==args.p_brand||state.owner_user_id!==args.p_owner)return {data:null,error:null};state.cancel_requested_at ||= new Date().toISOString();return {data:{...state},error:null};}if(process.env.AI_WALLET_FOUNDATION_ENABLED==='true')fundedReconciliationRpcs.push(name);if(['apply_verified_subscription_payment','apply_subscription_payment_with_usage_cycle'].includes(name)){if(rejectFirstChargeTime){assert.ok(Date.parse(args.p_provider_paid_at)<Date.parse(args.p_start));return {data:null,error:new Error('scheduled_first_charge_time_requires_review')};}if(args.p_start===rejectPaymentStart){if(rejectRenewalAfterCancel){state.renewal_charge_review_required=true;return {data:'renewal_review_required',error:null};}return {data:null,error:new Error('unpaid_period_gap')};}appliedStarts.push(args.p_start);state.paid_until=args.p_end;}if(name==='start_subscription_trial_for_mandate')trialGrantCount++;if(name==='restart_subscription_setup'){state.provider_subscription_id=null;state.provider_status='creating';state.attempt_no=(state.attempt_no||1)+1;state.retry_required=false;state.cancel_requested_at=null;state.cancelled_at=null;state.trial_ends_at=new Date(Math.floor(Date.now()/1000)*1000+78*3600000).toISOString();}return {data:null,error:null};}};
service.dependencies=()=>({db,gateway:{keyId:'rzp_test_fixture',get:async()=>({id:state.provider_subscription_id,plan_id:'plan_fixture',quantity:1,start_at:Date.parse(state.trial_ends_at)/1000,status:cancelledByProvider===state.provider_subscription_id?'cancelled':state.provider_status,...(cancelledByProvider===state.provider_subscription_id?cancelReadbackOverride:null)}),cancel:async()=>{cancelCount++;if(failCancel)throw new Error('offline');cancelledByProvider=state.provider_subscription_id;return {status:'cancelled'};},create:async()=>{createCount++;if(failCreate)throw new Error('ambiguous_timeout');return {id:'sub_replacement',plan_id:'plan_fixture',start_at:Date.parse(state.trial_ends_at)/1000,status:'created'};},recover:async()=>({id:'sub_recovered',plan_id:'plan_fixture',start_at:Date.parse(state.trial_ends_at)/1000}),invoices:async()=>({items:invoiceItems,complete:invoiceHistoryComplete}),payment:async id=>paymentDetailsById[id]||paymentDetails}});
(async()=>{process.env.NODE_ENV='test';process.env.BILLING_TEST_ENABLED='true';process.env.AI_TRIAL_METERING_ENABLED='true';const app=express();app.set('trust proxy','loopback');app.use(express.json());app.use((req,res,next)=>{req.auth=req.get('x-test-demo')==='true'?{userId:'demo_urban_user',sessionType:'demo',brandId:'urban-demo'}:{userId:req.get('x-test-user')||'owner'};next();});app.use('/subscriptions',require('../routes/subscriptions.routes'));const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const root=`http://127.0.0.1:${server.address().port}/subscriptions`;try{
 assert.equal((await fetch(root+'/other')).status,403);
 const accessHeaders={'x-forwarded-for':'192.0.2.52'};
 assert.equal((await fetch(root+'/client/owner-access',{headers:accessHeaders})).status,404);
 assert.equal((await fetch(root+'/other/owner-access',{headers:accessHeaders})).status,403);

 for (const [status,error] of [['verification_required','verified_business_trial_required'],
  ['used','verified_business_trial_already_used'],['checkout_pending','verified_business_trial_checkout_pending']]) {
  trialStatus=status;
  const eligibility=await fetch(root+'/client',{headers:{'x-forwarded-for':'192.0.2.50'}});
  assert.equal(eligibility.headers.get('cache-control'),'no-store');
  assert.equal((await eligibility.json()).trialEligibility,status);
  const declined=await fetch(root+'/client',{method:'POST',headers:{'Content-Type':'application/json','x-forwarded-for':'192.0.2.50'},
   body:JSON.stringify({planId:'starter-test-v1',consentVersion:service.CONSENT})});
  assert.equal(declined.status,409);
  assert.equal((await declined.json()).error,error);
 }
 trialStatus='available';
 assert.equal(createCount,0);
 const retentionPath=root+'/client/retention';
 const retentionHeaders={'x-forwarded-for':'192.0.2.51'};
 assert.equal((await fetch(retentionPath,{headers:retentionHeaders})).status,404);
 process.env.NODE_ENV='staging';
 process.env.SUPABASE_URL='https://eqhuiejxacgjmgrbubgw.supabase.co';
 try {
  const response=await fetch(retentionPath,{headers:retentionHeaders});
  assert.equal(response.headers.get('cache-control'),'no-store');
  const ownerRetention=await response.json();
  assert.equal(ownerRetention.retention.status,'retained');
  const other=await fetch(retentionPath,{headers:{...retentionHeaders,'x-test-user':'other-owner'}});
  assert.deepEqual(await other.json(),{retention:null});
  assert.equal((await fetch(retentionPath,{headers:{...retentionHeaders,'x-test-demo':'true'}})).status,403);
 } finally {process.env.NODE_ENV='test';delete process.env.SUPABASE_URL;}

 assert.equal((await fetch(root+'/other/access')).status,403);
 assert.deepEqual(await (await fetch(root+'/urban-demo/access',{headers:{'x-test-demo':'true'}})).json(),{mode:'demo',features:null});
 assert.equal((await fetch(root+'/client/access',{headers:{'x-test-demo':'true'}})).status,403);
 process.env.BILLING_TEST_ENABLED='false';
 const legacy=await (await fetch(root+'/client/access')).json();
 assert.deepEqual(legacy,{mode:'manual',features:null});
 process.env.BILLING_TEST_ENABLED='true';
 const access=await (await fetch(root+'/client/access')).json();
 assert.equal(access.mode,'subscription-test');
 assert.deepEqual(access.features,{widget:false,whatsapp:false,instagram:false});
 hasSubscription=false;
 assert.deepEqual(await (await fetch(root+'/client/access')).json(),{mode:'setup',features:null});
 hasClaim=false;
 assert.deepEqual(await (await fetch(root+'/client/access')).json(),{mode:'manual',features:null});
 hasSubscription=true;
 assert.equal((await (await fetch(root+'/client', {headers:{'x-test-user':'other'}})).json()).subscription,null);
 assert.equal((await fetch(root+'/client/cancel',{method:'POST'})).status,503);
 assert.ok(state.cancel_requested_at);assert.equal(state.cancelled_at,null);
 failCancel=false;
 cancelReadbackOverride={status:'authenticated'};
 assert.equal((await fetch(root+'/client/refresh',{method:'POST'})).status,503);
 assert.equal(state.cancelled_at,null,'a cancellation response alone cannot confirm closure');
 cancelReadbackOverride={id:'sub_wrong'};
 assert.equal((await fetch(root+'/client/refresh',{method:'POST'})).status,503);
 assert.equal(state.cancelled_at,null,'read-back must match the cancelled mandate');
 cancelReadbackOverride=null;
 invoiceHistoryComplete=false;
 assert.equal((await fetch(root+'/client/refresh',{method:'POST'})).status,503);
 assert.equal(state.cancelled_at,null,'unverified history must keep an unactivated checkout held');
 invoiceHistoryComplete=true;
 state.review_required=false;
 invoiceItems=[{status:'paid',amount:99900,billing_start:null,billing_end:null}];
 assert.equal((await fetch(root+'/client/refresh',{method:'POST'})).status,503);
 assert.equal(state.cancelled_at,null,'a charged checkout cannot release the business trial hold');
 assert.equal(state.review_required,true);
 invoiceItems=[{status:'paid',amount:500,billing_start:null,billing_end:null}];
 state.review_required=false;
 assert.equal((await fetch(root+'/client/refresh',{method:'POST'})).status,200);
 invoiceItems=[];
 cancelledByProvider=null;
 assert.ok(state.cancelled_at);assert.equal(state.provider_status,'cancelled');
 const count=cancelCount;await fetch(root+'/client/cancel',{method:'POST'});assert.equal(cancelCount,count);
 state.cancel_requested_at=null;state.cancelled_at=null;state.provider_status='completed';
 await service.reconcile({...state},service.dependencies());
 assert.equal(state.cancelled_at,null,'completed billing cycles must not masquerade as customer cancellation');
 state.cancel_requested_at=new Date().toISOString();
 await service.reconcile({...state},service.dependencies());
 assert.ok(state.cancelled_at,'a completed provider subscription closes an existing cancellation request');
 state.cancel_requested_at=null;state.cancelled_at=null;state.review_required=false;
 invoiceItems=[{status:'paid',amount:500,billing_start:null,billing_end:null}];
 await service.reconcile({...state},service.dependencies());
 assert.equal(state.review_required,false,'authorization invoice alone must not flag a missing recurring period');
 invoiceItems=[{status:'paid',amount:99900,billing_start:null,billing_end:null}];
 await assert.rejects(service.reconcile({...state},service.dependencies()),/trial_access_missing_requires_review/);
 assert.equal(state.review_required,true,'a plan-sized paid invoice without service dates must enter review');
 state.review_required=false;state.currency='INR';
 const periodStart=Math.ceil(Date.parse(state.trial_ends_at)/1000);
 invoiceItems=[{id:'inv_fixture',subscription_id:'sub_fixture',status:'paid',payment_id:'pay_fixture',order_id:'order_fixture',amount:99900,currency:'INR',billing_start:periodStart,billing_end:periodStart+86400}];
 await assert.rejects(service.reconcile({...state},service.dependencies()),/trial_access_missing_requires_review/);
 assert.equal(state.review_required,true,'a paid invoice without recorded full-trial access requires review');
 state.review_required=false;state.access_started_at=new Date(Date.now()-72*3600000).toISOString();
 paymentDetails={id:'pay_fixture',order_id:'order_fixture',status:'captured',amount:1,currency:'INR',amount_refunded:0};
 await assert.rejects(service.reconcile({...state},service.dependencies()),/invoice_requires_review/);
 assert.equal(state.review_required,true,'a mismatched captured payment must enter the billing review queue');
 state.review_required=false;
 invoiceItems=[{...invoiceItems[0],amount:500,billing_end:null}];
 await assert.rejects(service.reconcile({...state},service.dependencies()),/invoice_requires_review/);
 assert.equal(state.review_required,true,'a paid invoice with evidence of a billing period cannot be skipped as authorization');

 state.review_required=false;
 invoiceItems=[{status:'issued'}];
 invoiceHistoryComplete=false;
 await assert.rejects(service.reconcile({...state},service.dependencies()),/invoice_list_requires_review/);
 assert.equal(state.review_required,true,'an incomplete provider invoice page must enter review');
 invoiceHistoryComplete=true;
 state.review_required=false;invoiceItems=[];state.provider_status='authenticated';state.trial_ends_at=new Date(Date.now()+71*3600000).toISOString();state.provider_subscription_id='sub_fixture';state.access_started_at=null;state.paid_until=null;state.cancel_requested_at=null;state.cancelled_at=null;state.retry_required=false;
 const grantsBefore=trialGrantCount;
 await service.reconcile({...state},service.dependencies());
 assert.equal(state.provider_status,'cancelled');assert.equal(state.retry_required,true);assert.ok(state.cancel_requested_at);
 assert.equal(trialGrantCount,grantsBefore,'late authorization must not grant trial access');
 cancelledByProvider=null;
 assert.equal((await fetch(root+'/client/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consentVersion:'wrong'})})).status,409);
 invoiceItems=[{status:'paid',amount:99900,billing_start:null,billing_end:null}];
 assert.equal((await fetch(root+'/client/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consentVersion:service.CONSENT})})).status,409,'paid invoice must block replacement');
 assert.equal(state.review_required,true);
 state.review_required=false;invoiceItems=[];
 const replacement=await fetch(root+'/client/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consentVersion:service.CONSENT})});
 assert.equal(replacement.status,200);
 assert.equal((await replacement.json()).subscription.providerSubscriptionId,'sub_replacement');
 assert.equal(state.attempt_no,2);assert.equal(state.retry_required,false);
 assert.equal((await fetch(root+'/client/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consentVersion:service.CONSENT})})).status,409,'closed attempt cannot be restarted twice');
 state.retry_required=true;state.provider_status='cancelled';state.cancel_requested_at=new Date().toISOString();state.cancelled_at=new Date().toISOString();state.trial_ends_at=new Date(Math.floor(Date.now()/1000)*1000+71*3600000).toISOString();
 failCreate=true;
 const createsBefore=createCount;
 assert.equal((await fetch(root+'/client/restart',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({consentVersion:service.CONSENT})})).status,409);
 assert.equal(createCount,createsBefore+1,'ambiguous creation was attempted once');
 assert.equal(state.provider_subscription_id,null,'ambiguous create leaves a recoverable intent');
 await service.reconcile({...state},service.dependencies());
 assert.equal(state.provider_subscription_id,'sub_recovered');
 assert.equal(createCount,createsBefore+1,'reconciliation must recover, not duplicate a provider create');
 state.provider_status='active';state.retry_required=false;state.cancel_requested_at=null;state.cancelled_at=null;state.review_required=false;state.access_started_at=new Date(Date.parse(state.trial_ends_at)-72*3600000).toISOString();state.paid_until=null;
 const first=Math.floor(Date.parse(state.trial_ends_at)/1000), second=first+30*86400;
 invoiceItems=[
  {id:'inv_second',subscription_id:'sub_recovered',status:'paid',payment_id:'pay_second',order_id:'order_second',amount:99900,currency:'INR',billing_start:second,billing_end:second+30*86400},
  {id:'inv_first',subscription_id:'sub_recovered',status:'paid',payment_id:'pay_first',order_id:'order_first',amount:99900,currency:'INR',billing_start:first,billing_end:second}
 ];
 paymentDetailsById={pay_first:{id:'pay_first',order_id:'order_first',status:'captured',amount:99900,currency:'INR',amount_refunded:0},pay_second:{id:'pay_second',order_id:'order_second',status:'captured',amount:99900,currency:'INR',amount_refunded:0}};
 rejectFirstChargeTime=true;
 invoiceItems[1].paid_at=Math.floor(Date.now()/1000)-1;
 await assert.rejects(service.reconcile({...state},service.dependencies()),/scheduled_first_charge_time_requires_review/);
 assert.equal(state.review_required,true,'an early first charge must reach the existing payment review queue');
 assert.equal(state.paid_until,null,'review must not activate a paid period');
 assert.equal(appliedStarts.length,0);
 rejectFirstChargeTime=false;
 delete invoiceItems[1].paid_at;
 state.review_required=false;
 process.env.AI_WALLET_FOUNDATION_ENABLED='true';
 try { await service.reconcile({...state},service.dependencies()); }
 finally { delete process.env.AI_WALLET_FOUNDATION_ENABLED; }
 assert.deepEqual(appliedStarts,[new Date(first*1000).toISOString(),new Date(second*1000).toISOString()],'out-of-order provider invoices must be applied chronologically');
 assert.deepEqual(fundedReconciliationRpcs,['record_subscription_usage_cycle','apply_subscription_payment_with_usage_cycle','apply_subscription_payment_with_usage_cycle'],'only trial setup uses the standalone cycle RPC');
 const originalInvoices=invoiceItems;
 const originalPaidThrough=state.paid_until;
 const refundedInvoice={...originalInvoices[1],amount_paid:99900};
 invoiceItems=[refundedInvoice];
 Object.assign(paymentDetailsById.pay_first,{invoice_id:refundedInvoice.id,amount_refunded:100});
 quotePaymentPeriod={payment_id:'pay_verified',subscription_id:state.id,provider_subscription_id:state.provider_subscription_id,
  payment_id:refundedInvoice.payment_id,invoice_id:refundedInvoice.id,amount_paise:99900,
  period_start:new Date(first*1000).toISOString(),period_end:new Date(second*1000).toISOString()};
 for (let attempt=0;attempt<2;attempt++) await service.reconcile({...state},service.dependencies());
 assert.equal(state.subscription_refund_review_required,true);
 assert.equal(state.review_required,false);
 assert.equal(state.paid_until,originalPaidThrough);
 assert.equal(appliedStarts.length,2,'partial refund reconciliation never reposts the payment');
 const refundStatus=(await (await fetch(root+'/client')).json()).subscription;
 assert.equal(refundStatus.subscriptionRefundReviewRequired,true);
 assert.equal(refundStatus.reviewRequired,false);
 assert.equal(refundStatus.paidUntil,originalPaidThrough);
 const otherBilling=await fetch(root+'/client',{headers:{'x-test-user':'other-owner'}});
 assert.deepEqual(await otherBilling.json(),{subscription:null,trialEligibility:'unavailable'});
 const verifiedRefundPeriod=quotePaymentPeriod;
 for (const conflictingLedger of [null,{...verifiedRefundPeriod,subscription_id:'other'},
  {...verifiedRefundPeriod,provider_subscription_id:'sub_other'},{...verifiedRefundPeriod,period_end:state.paid_until}]) {
  quotePaymentPeriod=conflictingLedger;
  state.review_required=false;
  await assert.rejects(service.reconcile({...state},service.dependencies()),/payment_requires_review/);
  assert.equal(state.review_required,true,'missing or conflicting ledger evidence fails closed');
 }
 quotePaymentPeriod=verifiedRefundPeriod;
 paymentDetailsById.pay_first.amount_refunded=99900;
 state.review_required=false;
 await assert.rejects(service.reconcile({...state},service.dependencies()),/payment_requires_review/);
 assert.equal(state.review_required,true,'full refunds retain existing financial review behavior');
 assert.equal(appliedStarts.length,2);
 unpostedRefund={subscription_id:state.id,provider_subscription_id:state.provider_subscription_id,
  invoice_id:refundedInvoice.id,payment_id:refundedInvoice.payment_id};
 state.review_required=false;
 await service.reconcile({...state},service.dependencies());
 assert.equal(state.review_required,false,'audited unposted refund preserves existing paid access');
 assert.equal(state.paid_until,originalPaidThrough);
 assert.equal(appliedStarts.length,2);
 await assert.rejects(service.reconcile({...state},service.dependencies(),{requireSettledMandate:true}),
  /subscription_payment_refund_pending_review/);
 unpostedRefund=null;
 quotePaymentPeriod=null;
 state.review_required=false;
 state.subscription_refund_review_required=false;
 const gapStart=second+31*86400;rejectPaymentStart=new Date(gapStart*1000).toISOString();
 invoiceItems=[{id:'inv_gap',subscription_id:'sub_recovered',status:'paid',payment_id:'pay_gap',order_id:'order_gap',amount:99900,currency:'INR',billing_start:gapStart,billing_end:gapStart+30*86400}];
 paymentDetailsById.pay_gap={id:'pay_gap',order_id:'order_gap',status:'captured',amount:99900,currency:'INR',amount_refunded:0};
 await assert.rejects(service.reconcile({...state},service.dependencies()),/unpaid_period_gap/);
 assert.equal(state.review_required,true,'database period rejection must reach the operator review queue');
 assert.equal(appliedStarts.length,2,'rejected gap cannot extend paid access');
 const previousPaidUntil=state.paid_until;
 state.review_required=false;
 rejectRenewalAfterCancel=true;
 await assert.rejects(service.reconcile({...state},service.dependencies()),/renewal_charge_after_cancellation_requires_review/);
 assert.equal(state.renewal_charge_review_required,true);
 assert.equal(state.review_required,false,'a disputed new charge must not revoke verified paid access');
 assert.equal(state.paid_until,previousPaidUntil);

 state.review_required=false;state.plan_version='starter-test-v1';state.amount_paise=99900;
 state.access_started_at=new Date(Date.now()-10*86400000).toISOString();
 state.paid_until=new Date(Date.now()+20*86400000).toISOString();
 const quoteHeaders={'x-forwarded-for':'192.0.2.52'};
 assert.equal((await fetch(root+'/client/plan-change-quote?targetPlanId=growth-test-v1',{headers:{...quoteHeaders,'x-test-user':'other'}})).status,404);
 assert.equal((await fetch(root+'/client/plan-change-quote?targetPlanId=growth-test-v1',{headers:quoteHeaders})).status,409);
 quotePaymentPeriod={payment_id:'pay_verified',subscription_id:state.id,period_start:state.access_started_at,period_end:state.paid_until,amount_paise:99900};
 assert.equal((await fetch(root+'/client/plan-change-quote?targetPlanId=growth-test-v1',{headers:quoteHeaders})).status,409,
  'unresolved renewal charge blocks a plan-change quote even with a verified current period');
 state.renewal_charge_review_required=false;
 const estimateResponse=await fetch(root+'/client/plan-change-quote?targetPlanId=growth-test-v1',{headers:quoteHeaders});
 assert.equal(estimateResponse.status,200);
 assert.equal(estimateResponse.headers.get('Cache-Control'),'no-store');
 const estimate=await estimateResponse.json();
 assert.equal(estimate.brandId,'client');
 assert.equal(estimate.usage,null);
 assert.equal(estimate.quote.additionalBaseAmountPaise,220000);
 assert.equal(estimate.quote.proration.estimatedAdditionalBasePaise,146667);
 assert.ok(estimate.quote.proration.includedTokenIncrement>=3333330 && estimate.quote.proration.includedTokenIncrement<=3333333);
 assert.equal(estimate.checkoutAvailable,false,'unapproved tax and payment terms cannot open checkout');
 assert.equal((await fetch(root+'/client/plan-change-quote?targetPlanId=unknown',{headers:quoteHeaders})).status,409);
 process.env.AI_FUNDED_USAGE_ENABLED='true';
 process.env.AI_WALLET_FOUNDATION_ENABLED='true';
 quoteUsageCycle={
  brand_id:state.brand_id,subscription_id:state.id,cycle_kind:'paid',source_payment_id:quotePaymentPeriod.payment_id,
  period_start:quotePaymentPeriod.period_start,period_end:quotePaymentPeriod.period_end,
  included_allowance:'1000000',included_used:'400000',included_reserved:'15000'
 };
 const projectedResponse=await fetch(root+'/client/plan-change-quote?targetPlanId=growth-test-v1',{headers:quoteHeaders});
 assert.equal(projectedResponse.status,200);
 const projected=await projectedResponse.json();
 assert.deepEqual(projected.usage,{
  used:'400000',reserved:'15000',available:'585000',
  projectedAvailable:String(585000+projected.quote.proration.includedTokenIncrement)
 });
 state.plan_version='standard-test-v1';state.amount_paise=249900;state.provider_status='authenticated';
 const nextCycleResponse=await fetch(root+'/client/plan-change-quote?targetPlanId=starter-test-v1',{headers:quoteHeaders});
 assert.equal(nextCycleResponse.status,200);
 const nextCycle=await nextCycleResponse.json();
 assert.equal(nextCycle.quote.direction,'downgrade');
 assert.equal(nextCycle.quote.targetIncludedTokensPerPaidCycle,1_000_000);
 assert.equal(nextCycle.quote.proposedEffectiveAt,quotePaymentPeriod.period_end);
 assert.equal(nextCycle.quote.additionalBaseAmountPaise,0);
 assert.equal(nextCycle.usage,null);
 assert.equal(nextCycle.checkoutAvailable,false);
 const verifiedAnchor=quotePaymentPeriod;
 quotePaymentPeriod=null;
 assert.equal((await fetch(root+'/client/plan-change-quote?targetPlanId=starter-test-v1',{headers:quoteHeaders})).status,409);
 quotePaymentPeriod=verifiedAnchor;
 state.plan_version='starter-test-v1';state.amount_paise=99900;
 delete process.env.AI_FUNDED_USAGE_ENABLED;
 delete process.env.AI_WALLET_FOUNDATION_ENABLED;
 state.provider_status='completed';
 const closedMandate={requireSettledMandate:true};
 const priorInvoiceItems=invoiceItems;
 for(const invoice of [
  {status:'issued',amount:99900}, {status:'draft',amount:99900},
  {status:'partially_paid',amount:500}, {status:'cancelled',amount:99900,amount_paid:50}
 ]){
  invoiceItems=[invoice];
  await assert.rejects(service.reconcile({...state},service.dependencies(),closedMandate),/old_mandate_has_unresolved_invoice/);
 }
 invoiceItems=[{status:'cancelled',amount:99900,amount_paid:0}];
 await service.reconcile({...state},service.dependencies(),closedMandate);
 invoiceItems=priorInvoiceItems;
 const staleSnapshot={...state};
 const previous=service.dependencies();
 const racedDeps={...previous,gateway:{...previous.gateway,get:async id=>{
  state.provider_subscription_id='sub_new';
  return {id,plan_id:staleSnapshot.provider_plan_id,quantity:1,
   start_at:Date.parse(staleSnapshot.trial_ends_at)/1000,status:'cancelled'};
 }}};
 await assert.rejects(service.reconcile(staleSnapshot,racedDeps),/subscription_mandate_changed/);
 assert.equal(state.provider_subscription_id,'sub_new');
 assert.equal(state.provider_status,staleSnapshot.provider_status);
 assert.equal(state.cancelled_at,staleSnapshot.cancelled_at);
 Object.assign(state,{provider_status:'halted',renewal_charge_review_required:false,
  paid_until:new Date(Date.now()-3600000).toISOString(),cancelled_at:null,cancel_requested_at:null});
 invoiceItems=[];
 const recordCount=renewalObservations.length;
 const incomplete={...previous,gateway:{...previous.gateway,invoices:async()=>({items:[],complete:false})}};
 await assert.rejects(service.reconcile({...state},incomplete),/invoice_list_requires_review/);
 assert.equal(renewalObservations.length,recordCount);
 state.review_required=false;
 await service.reconcile({...state},previous);
 const observation=renewalObservations.at(-1);
 assert.equal(renewalObservations.length,recordCount+1);
 assert.equal(observation.p_provider,'sub_new');
 assert.equal(observation.p_paid_until,state.paid_until);
 assert.equal(observation.p_status,'halted');
 assert.ok(Date.parse(observation.p_observed_at)>=Date.parse(state.paid_until));
 const delayedRead=Promise.withResolvers();
 const readStarted=Promise.withResolvers();
 const providerStatus=status=>({
  id:state.provider_subscription_id,plan_id:state.provider_plan_id,quantity:1,
  start_at:Date.parse(state.provider_start_at||state.trial_ends_at)/1000,status
 });
 const newer={...previous,gateway:{...previous.gateway,get:async()=>providerStatus('active')}};
 const older={...previous,gateway:{...previous.gateway,get:async()=>{
  const response=providerStatus('halted');
  readStarted.resolve();
  await delayedRead.promise;
  return response;
 }}};
 const staleCheck=service.reconcile({...state},older);
 await readStarted.promise;
 const applied=await service.reconcile({...state},newer);
 delayedRead.resolve();
 await assert.rejects(staleCheck,/subscription_observation_superseded/);
 assert.equal(state.provider_status,'active');
 assert.equal(state.last_checked_at,applied.last_checked_at);
 assert.equal(renewalObservations.at(-1).p_status,'active');

 const ledgerBoundary=new Date(Date.now()+30*86400000).toISOString();
 beforeStatusWrite=()=>{
  state.paid_until=ledgerBoundary;
  beforeStatusWrite=null;
 };
 await assert.rejects(service.reconcile({...state},newer),/subscription_observation_superseded/);
 assert.equal(state.paid_until,ledgerBoundary);
 assert.equal(state.last_checked_at,applied.last_checked_at);

 const cancelledAt=new Date().toISOString();
 Object.assign(state,{provider_status:'cancelled',cancel_requested_at:null,cancelled_at:cancelledAt});
 await assert.rejects(service.reconcile({...state},newer),/subscription_terminal_status_conflict/);
 assert.equal(state.provider_status,'cancelled');
 assert.equal(state.cancelled_at,cancelledAt);

 Object.assign(state,{provider_status:'created',paid_until:null,access_started_at:null,cancelled_at:null,trial_ends_at:new Date(Date.now()+77*3600000).toISOString()});
 const staleClosure={...previous,gateway:{
  ...previous.gateway,get:async()=>providerStatus('cancelled'),
  invoices:async()=>{
   state.last_checked_at=new Date(Date.parse(state.last_checked_at)+1000).toISOString();
   return {items:[],complete:true};
  }
 }};
 await assert.rejects(service.reconcile({...state},staleClosure),/subscription_observation_superseded/);
 assert.equal(state.cancelled_at,null,'Only the current observation can confirm an unactivated checkout closure');
 state.cancelled_at=cancelledAt;
 await assert.rejects(service.reconcile({...state},staleClosure,{requireSettledMandate:true}),/subscription_observation_superseded/);
 state.cancelled_at=null;
 state.provider_status='halted';
 state.paid_until=observation.p_paid_until;
 state.access_started_at=new Date(Date.now()-30*86400000).toISOString();
 const link='https://rzp.io/rzp/TestRecovery';
 let remoteRecovery={short_url:link};
 let cancelDuringRead=false;
 service.dependencies=()=>({...previous,gateway:{...previous.gateway,get:async id=>{
  if(cancelDuringRead)state.cancel_requested_at=new Date().toISOString();
  return {...await previous.gateway.get(id),...remoteRecovery};
 }}});
 const recoveryUrl=root+'/client/renewal/recovery';
 const recovery=await fetch(recoveryUrl);
 assert.equal(recovery.status,200);
 assert.equal(recovery.headers.get('cache-control'),'no-store');
 assert.deepEqual(await recovery.json(),{checkoutUrl:link});
 assert.deepEqual(await (await fetch(recoveryUrl,{headers:{'x-test-user':'other-owner'}})).json(),{checkoutUrl:null});
 for (const remote of [{short_url:'https://rzp.io.evil.test/rzp/TestRecovery'},{short_url:`${link}?redirect=elsewhere`},
  {short_url:link,status:'active'},{short_url:link,plan_id:'plan_other'}]) {
  remoteRecovery=remote;
  const response=await fetch(recoveryUrl);
  const body=await response.json();
  if(remote.plan_id)assert.equal(response.status,503);
  else assert.deepEqual(body,{checkoutUrl:null});
 }
 remoteRecovery={short_url:link};
 state.subscription_refund_review_required=true;
 assert.deepEqual(await (await fetch(recoveryUrl)).json(),{checkoutUrl:null});
 state.subscription_refund_review_required=false;
 cancelDuringRead=true;
 assert.deepEqual(await (await fetch(recoveryUrl)).json(),{checkoutUrl:null});
 console.log('PASS workspace isolation, cancellation retry, paid-invoice review and stale mandate or status rejection');

 const noticeWrites=[];
 const noticeDeps={...previous,db:{...db,rpc:async(name,args)=>{
  if(name==='record_credit_subscription_notice'){
   noticeWrites.push(args);
   return {data:true,error:null};
  }
  return db.rpc(name,args);
 }}};
 Object.assign(process.env,{NODE_ENV:'staging',CREDIT_BILLING_OFFER_TEST_ENABLED:'true',
  SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
  ISOLATED_TEST_SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
  PRODUCTION_SUPABASE_URL:'https://apiqffvbwumuwgiutexr.supabase.co'});
 const reminderDue=Math.floor(Date.now()/1000)*1000+43200000;
 Object.assign(state,{plan_version:'credit-subscription-inr-v1',provider_status:'authenticated',currency:'INR',
  trial_ends_at:new Date(reminderDue).toISOString(),provider_start_at:new Date(reminderDue).toISOString(),
  paid_until:null,cancel_requested_at:null,cancelled_at:null,review_required:false,renewal_charge_review_required:false});
 invoiceItems=[];
 await service.reconcile({...state},noticeDeps);
 assert.deepEqual(noticeWrites,[{p_subscription:state.id,p_provider:state.provider_subscription_id,
  p_checked_at:state.last_checked_at,p_status:'authenticated',p_failed_invoice:null}]);

 const failedDue=Math.floor(Date.now()/1000)-3600;
 state.trial_ends_at=new Date(failedDue*1000).toISOString();
 state.provider_start_at=state.trial_ends_at;
 state.provider_status='pending';
 const failed={id:'inv_FailedCredit',subscription_id:state.provider_subscription_id,currency:'INR',status:'issued',
  amount:99900,amount_paid:0,amount_due:99900,billing_start:failedDue,billing_end:failedDue+30*86400};
 for(const invoices of [[],[{...failed,billing_start:failedDue+1}],[{...failed,amount_paid:1}],
  [{...failed,subscription_id:'sub_Other'}],[failed,{...failed,id:'inv_ConflictingCredit'}]]){
  invoiceItems=invoices;
  await service.reconcile({...state},noticeDeps);
 }
 assert.equal(noticeWrites.length,1,'Ambiguous or unmatched invoices may not create customer notices');
 invoiceItems=[failed];
 await service.reconcile({...state},noticeDeps);
 assert.equal(noticeWrites.at(-1).p_failed_invoice,failed.id);
 assert.equal(noticeWrites.at(-1).p_status,'pending');
 state.paid_until=new Date(failedDue*1000).toISOString();
 state.provider_status='halted';
 await service.reconcile({...state},noticeDeps);
 assert.equal(noticeWrites.length,3);
 assert.equal(noticeWrites.at(-1).p_status,'halted');
 assert.equal(renewalObservations.at(-1).p_status,'halted','Customer notice keeps the existing grace observation');
 const supersededNotice={...noticeDeps,gateway:{...noticeDeps.gateway,invoices:async()=>{
  state.last_checked_at=new Date(Date.parse(state.last_checked_at)+1000).toISOString();
  return {items:[failed],complete:true};
 }}};
 await service.reconcile({...state},supersededNotice);
 assert.equal(noticeWrites.length,3,'A superseded provider read cannot send a stale payment failure notice');
 console.log('PASS credit notice write requires a current completed provider read and exact unpaid invoice evidence');
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}})().catch(e=>{console.error(e);process.exitCode=1});
