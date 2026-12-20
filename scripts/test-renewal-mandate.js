const assert=require('node:assert/strict');
const billing=require('../services/subscriptionBilling.service');
const renewal=require('../services/renewalMandate.service');

const now=Date.now();
const s={id:'local',brand_id:'client',owner_user_id:'owner',provider_subscription_id:'sub_old',
 provider_plan_id:'plan_fixture',plan_version:'starter-test-v1',provider_status:'completed',
 trial_ends_at:new Date(now-60*86400000).toISOString(),provider_start_at:new Date(now-60*86400000).toISOString(),
 access_started_at:new Date(now-63*86400000).toISOString(),paid_until:new Date(Math.floor(now/1000)*1000+30*86400000).toISOString(),
 amount_paise:99900,currency:'INR',review_required:false,cancel_requested_at:null,cancelled_at:null};
let intent=null,createCount=0,remoteStatus='created',reactivationStart=null,reactivationInvoices=[];
let downgradeAmountPaid=99900,downgradePaidCount=0,closeActiveHandoff=false,nextPaidUntil=null;
let recoveredRenewalPayment=null,firstRenewal=null;
const downgradeObservations=[];
const chargeReviewObservations=[];
const terminalObservations=[];
let samePlanPaidCount=0,historyComplete=true,changeIntentBeforeTerminalWrite=false;
let downgradeShortUrl='https://rzp.io/rzp/TestRecovery';
let workspaceClaim;
const db={
 from(table){const filters=[];let patch;
  const q={select(){return this;},eq(k,v){filters.push([k,v]);return this;},is(k,v){filters.push([k,v]);return this;},
   update(v){patch=v;return this;},single(){return this;},maybeSingle(){return this;},
   then(resolve){const row=table==='billing_subscriptions'?s:intent;
    const matches=row&&filters.every(([k,v])=>k==='workspace.claim.owner_user_id'?v===workspaceClaim:
     k==='workspace.is_active'?v===true:row[k]===v);
    if(matches&&patch)Object.assign(row,patch);
    return Promise.resolve({data:matches?{...row}:null,error:null}).then(resolve);}};
  return q;
 },
 async rpc(name,args){
  if(name==='record_same_plan_renewal_terminal_observation'){
   terminalObservations.push(args);
   assert.equal(args.p_subscription,s.id);
   assert.equal(args.p_predecessor,s.provider_subscription_id);
   assert.equal(args.p_provider,intent.provider_subscription_id);
   assert.equal(args.p_replacement,intent.id);
   if(changeIntentBeforeTerminalWrite)intent.cancel_requested_at=new Date().toISOString();
   if(args.p_expected_cancel_requested_at!==intent.cancel_requested_at) return {data:false,error:null};
   assert.equal(args.p_expected_status,intent.provider_status);
   intent.provider_status=args.p_terminal_status;
   if(args.p_requires_review)s.renewal_charge_review_required=true;
   else intent.closed_at=new Date().toISOString();
   return {data:true,error:null};
  }
  if(name==='record_billing_renewal_charge_review'){
   assert.equal(args.p_subscription,s.id);
   assert.equal(args.p_expected_provider,s.provider_subscription_id);
   assert.equal(args.p_observed_provider,intent.provider_subscription_id);
   assert.equal(args.p_replacement,intent.id);
   chargeReviewObservations.push(args);
   s.renewal_charge_review_required=true;
   return {data:true,error:null};
  }
  if(['create_verified_renewal_mandate_intent','create_expired_subscription_reactivation','create_expired_reactivation_with_plan'].includes(name)){
   assert.equal(intent,null);
   assert.equal(args.p_provider,s.provider_subscription_id);
   assert.equal(args.p_status,s.provider_status);
   assert.equal(args.p_paid_until,s.paid_until);
   const immediate=name!=='create_verified_renewal_mandate_intent';
   intent={id:args.p_replacement,subscription_id:s.id,old_provider_subscription_id:s.provider_subscription_id,
    provider_subscription_id:null,provider_plan_id:args.p_plan?.provider_plan_id??s.provider_plan_id,plan_version:args.p_plan?.id??s.plan_version,reactivation_plan:args.p_plan,
    scheduled_start_at:immediate?null:s.paid_until,previous_paid_until:immediate?s.paid_until:null,reactivation_checkout_expires_at:immediate?new Date(now+3600000).toISOString():null,previous_cancel_requested_at:args.p_cancel_requested_at,previous_cancelled_at:args.p_cancelled_at,provider_status:'creating',activated_at:null,closed_at:null,cancel_requested_at:null};
  }
  if(name==='create_scheduled_subscription_downgrade'){
   assert.equal(args.p_owner,'owner');
   assert.equal(args.p_plan.id,'starter-test-v1');
   assert.equal(args.p_paid_until,s.paid_until);
   intent={id:args.p_replacement,subscription_id:s.id,old_provider_subscription_id:s.provider_subscription_id,
    provider_subscription_id:null,provider_plan_id:args.p_plan.provider_plan_id,plan_version:args.p_plan.id,
    downgrade_plan:args.p_plan,downgrade_owner_user_id:args.p_owner,scheduled_start_at:s.paid_until,
    previous_plan_version:s.plan_version,previous_provider_plan_id:s.provider_plan_id,
    previous_amount_paise:s.amount_paise,previous_provider_start_at:s.provider_start_at,
    previous_cancel_requested_at:args.p_cancel_requested_at,previous_cancelled_at:args.p_cancelled_at,
    provider_status:'creating',activated_at:null,closed_at:null,cancel_requested_at:null};
   if(args.p_consent===renewal.ACTIVE_DOWNGRADE_CONSENT){
    intent.downgrade_handoff_started_at=new Date().toISOString();
    intent.previous_cancel_requested_at=intent.downgrade_handoff_started_at;
    s.cancel_requested_at=intent.downgrade_handoff_started_at;
   }
  }
  if(name==='claim_active_downgrade_creation'){
   assert.equal(args.p_owner,s.owner_user_id);
   assert.equal(args.p_checked_at,s.last_checked_at);
   assert.equal(s.provider_status,'cancelled');
   assert.ok(s.cancelled_at);
   if(intent.downgrade_create_claimed_at)return {data:'already_claimed',error:null};
   intent.downgrade_create_claimed_at=new Date().toISOString();
   intent.previous_cancelled_at=s.cancelled_at;
   return {data:'claimed',error:null};
  }
  if(name==='observe_downgrade_provider_state'){
   assert.equal(args.p_provider,intent.provider_subscription_id);
   assert.equal(args.p_replacement,intent.id);
   downgradeObservations.push(args);
   intent.provider_status=args.p_status;
   intent.downgrade_failed_invoice_id=args.p_failed_invoice;
   intent.downgrade_observed_at=args.p_observed_at;
   if(args.p_close)intent.closed_at=new Date().toISOString();
   return {data:true,error:null};
  }
  if(name==='apply_observed_scheduled_subscription_downgrade'){
   assert.equal(args.p_provider,'sub_downgrade');
   assert.equal(args.p_start,s.paid_until);
   assert.equal(args.p_amount,99900);
   assert.equal(args.p_expected_observed_at,downgradeObservations.at(-1).p_observed_at);
   s.plan_version=intent.plan_version;
   s.provider_subscription_id=args.p_provider;
   s.paid_until=args.p_end;
   intent.activated_at=new Date().toISOString();
   return {data:true,error:null};
  }
  if(name==='request_subscription_cancellation'){
   assert.equal(args.p_brand,s.brand_id);
   assert.equal(args.p_owner,s.owner_user_id);
   s.cancel_requested_at ||= new Date().toISOString();
   if(intent&&!intent.activated_at&&!intent.closed_at)intent.cancel_requested_at ||= s.cancel_requested_at;
   return {data:{...s},error:null};
  }
  if(name==='activate_renewal_mandate'){
   assert.equal(intent.provider_status,'authenticated');
   s.provider_subscription_id=intent.provider_subscription_id;
   s.provider_start_at=intent.scheduled_start_at;
   s.provider_status='authenticated';
   s.cancel_requested_at=null;s.cancelled_at=null;
   intent.activated_at=new Date().toISOString();
  }
  if(name==='apply_expired_subscription_reactivation'){
   assert.equal(args.p_provider,'sub_reactivation');
   assert.equal(args.p_start,args.p_provider_start);
   assert.equal(args.p_amount,249900);
   s.provider_subscription_id=args.p_provider;
   s.paid_until=args.p_end;
   intent.activated_at=new Date().toISOString();
  }
  if(name==='apply_verified_first_same_plan_renewal'){
   assert.equal(args.p_owner,s.owner_user_id);
   assert.equal(args.p_replacement,intent.id);
   assert.equal(args.p_provider,intent.provider_subscription_id);
   assert.equal(args.p_start,s.paid_until);
   recoveredRenewalPayment=args;
   s.provider_subscription_id=args.p_provider;
   s.paid_until=args.p_end;
   intent.provider_status='active';
   intent.activated_at=new Date().toISOString();
   return {data:'paid',error:null};
  }
  return {data:null,error:null};
 }
};
const gateway={
 keyId:'rzp_test_fixture',
 get:async id=>id==='sub_old'
  ?{id,plan_id:s.provider_plan_id,quantity:1,status:s.provider_status,start_at:Date.parse(s.trial_ends_at)/1000}
  :intent.reactivation_checkout_expires_at ? {
   id,plan_id:intent.provider_plan_id,quantity:1,status:remoteStatus,start_at:reactivationStart,
   expire_by:Date.parse(intent.reactivation_checkout_expires_at)/1000,
   notes:{teviq_replacement_id:intent.id,teviq_subscription_id:intent.subscription_id}
  } : {id,plan_id:intent.provider_plan_id,quantity:1,status:remoteStatus,start_at:Date.parse(intent.scheduled_start_at)/1000,
   paid_count:intent.downgrade_plan?downgradePaidCount:firstRenewal?.paidCount??samePlanPaidCount,
   expire_by:Date.parse(intent.scheduled_start_at)/1000-72*3600,short_url:downgradeShortUrl,
   notes:{teviq_replacement_id:intent.id,teviq_subscription_id:intent.subscription_id}},
 createReactivation:async intent=>gateway.get('sub_reactivation'),
 invoices:async()=>firstRenewal?.history??{complete:historyComplete,items:reactivationInvoices},
 plan:async id=>({period:'monthly',interval:1,item:{amount:id==='plan_starter'?99900:249900,currency:'INR'}}),
 payment:async id=>id==='pay_firstRenewal' ? firstRenewal.payment : id==='pay_downgrade'
  ? {id,invoice_id:'inv_downgrade',order_id:'order_downgrade',amount:downgradeAmountPaid,currency:'INR',status:'captured',amount_refunded:0}
  : ({id:'pay_reactivation',order_id:'order_reactivation',amount:249900,currency:'INR',status:'captured',amount_refunded:0}),
 createRenewal:async()=>{createCount++;if(intent.downgrade_plan)return gateway.get('sub_downgrade');throw new Error('ambiguous_timeout');},
 cancel:async()=>{remoteStatus='cancelled';return {status:'cancelled'};},
 recoverRenewal:async()=>({id:'sub_recovered',plan_id:intent.provider_plan_id,start_at:Date.parse(intent.scheduled_start_at)/1000,status:'created'})
};
const originalReconcile=billing.reconcile;
billing.reconcile=async (row,_deps,options)=>{
 assert.deepEqual(options,{requireSettledMandate:true});
 if(intent?.downgrade_handoff_started_at&&!intent.downgrade_create_claimed_at){
  if(!closeActiveHandoff)throw new Error('predecessor_cancel_timeout');
  s.provider_status='cancelled';
  s.cancelled_at=new Date().toISOString();
  s.last_checked_at=s.cancelled_at;
  return {...s};
 }
 if(nextPaidUntil){
  s.paid_until=nextPaidUntil;
  nextPaidUntil=null;
  return {...s};
 }
 return row;
};
(async()=>{
 const deps={db,gateway};
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/ambiguous_timeout/);
 assert.equal(createCount,1);
 assert.equal(intent.provider_subscription_id,null);
 const realNow=Date.now;
 Date.now=()=>Date.parse(s.paid_until)-73*60*60*1000;
 try{
  const resumed=await renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps);
  assert.equal(resumed.id,intent.id,'an existing mandate remains resumable near its deadline');
  assert.equal(createCount,1);
  Date.now=()=>Date.parse(s.paid_until)-71*60*60*1000;
  await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/renewal_authorization_expired/);
  assert.equal(createCount,1,'expired authorization must not create or reopen a mandate');
 }finally{Date.now=realNow;}
 await renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps);
 assert.equal(createCount,1,'retry must reuse the recorded intent');
 assert.equal(await renewal.refreshProviderReplacement({
  subscriptionId:s.id,replacementId:'stale-replacement'
 },deps),null);
 assert.equal(intent.provider_subscription_id,null,'a stale provider event must not advance a newer mandate');
 const pending=await renewal.refreshProviderReplacement({subscriptionId:s.id,replacementId:intent.id},deps);
 assert.equal(pending.provider_subscription_id,'sub_recovered');
 assert.equal(s.provider_subscription_id,'sub_old','created replacement must not switch access');
 for(const status of ['active','pending','halted']){
  remoteStatus=status;s.review_required=false;
  await assert.rejects(renewal.refresh({brandId:'client',userId:'owner'},deps),/renewal_payment_requires_review/);
  assert.equal(s.review_required,true,'unactivated charge-capable mandate must appear in operator review');
  assert.equal(intent.provider_status,status);
  assert.equal(s.provider_subscription_id,'sub_old');
  assert.equal(intent.activated_at,null);
 }
 s.review_required=false;
 remoteStatus='authenticated';
 const active=await renewal.refresh({brandId:'client',userId:'owner'},deps);
 assert.ok(active.activated_at);
 assert.equal(s.provider_subscription_id,'sub_recovered');
 assert.equal(s.provider_start_at,intent.scheduled_start_at);
 assert.equal(s.trial_ends_at,new Date(now-60*86400000).toISOString(),'renewal must not restart trial');
 assert.equal(createCount,1);
 s.provider_subscription_id='sub_old';s.provider_start_at=s.trial_ends_at;s.provider_status='completed';intent=null;remoteStatus='created';
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/ambiguous_timeout/);
 // Repair a cancellation recorded by the previous separate-write flow.
 s.cancel_requested_at=new Date().toISOString();
 const ownerInput={brandId:'client',userId:'owner'};
 historyComplete=false;
 await assert.rejects(renewal.refresh(ownerInput,deps),/invoice_list_requires_review/);
 assert.equal(intent.closed_at,null,'a cancelled mandate remains open when invoice verification is incomplete');
 assert.equal(terminalObservations.length,0);
 historyComplete=true;
 samePlanPaidCount=1;
 await assert.rejects(renewal.refresh(ownerInput,deps),/renewal_payment_evidence_pending/);
 assert.equal(intent.closed_at,null);
 samePlanPaidCount=0;
 const pendingFirstInvoice={id:'inv_RenewalFirst',subscription_id:intent.provider_subscription_id,
  status:'issued',amount:99900,amount_paid:0,payment_id:null,currency:'INR',
  billing_start:Date.parse(intent.scheduled_start_at)/1000,
  billing_end:Date.parse(intent.scheduled_start_at)/1000+30*86400};
 reactivationInvoices=[pendingFirstInvoice];
 await assert.rejects(renewal.refresh(ownerInput,deps),/renewal_invoice_closure_pending/);
 assert.equal(intent.closed_at,null,'an outstanding recurring invoice prevents a second mandate');
 assert.equal(terminalObservations.length,0);
 reactivationInvoices=[{...pendingFirstInvoice,status:'cancelled'},
  {id:'inv_RenewalAuth',subscription_id:intent.provider_subscription_id,status:'paid',amount:500,
   amount_paid:500,payment_id:'pay_RenewalAuth',currency:'INR'}];
 const cancelled=await renewal.refresh({brandId:'client',userId:'owner'},deps);
 assert.equal(cancelled.provider_status,'cancelled');
 assert.ok(cancelled.closed_at);
 assert.equal(cancelled.cancel_requested_at,s.cancel_requested_at);
 assert.equal(s.provider_subscription_id,'sub_old','cancelling pending renewal must leave the old mandate record intact');
 assert.equal(terminalObservations.at(-1).p_requires_review,false,'a nominal authorization does not make an unpaid renewal charge');
 intent=null;remoteStatus='created';s.review_required=false;s.cancel_requested_at=null;
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/ambiguous_timeout/);
 remoteStatus='cancelled';
 await db.rpc('request_subscription_cancellation',{p_brand:'client',p_owner:'owner'});
 await renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps)
  .then(()=>assert.fail('Cancellation intent allowed another checkout'),error=>assert.match(error.message,/renewal_cancellation_pending/));
 samePlanPaidCount=1;
 reactivationInvoices=[{...pendingFirstInvoice,subscription_id:'sub_recovered',status:'paid',amount_paid:99900,payment_id:'pay_RenewalFirst'}];
 await assert.rejects(renewal.refresh(ownerInput,deps),/renewal_payment_requires_review/);
 assert.equal(intent.closed_at,null,'a captured first invoice must keep the replacement in the review queue');
 assert.equal(s.renewal_charge_review_required,true);
 assert.equal(terminalObservations.at(-1).p_invoice,'inv_RenewalFirst');
 assert.equal(terminalObservations.at(-1).p_payment,'pay_RenewalFirst');
 assert.equal(s.provider_subscription_id,'sub_old');
 Object.assign(s,{renewal_charge_review_required:false,cancel_requested_at:null});
 intent=null;remoteStatus='created';samePlanPaidCount=0;reactivationInvoices=[];
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/ambiguous_timeout/);
 remoteStatus='expired';
 changeIntentBeforeTerminalWrite=true;
 await assert.rejects(renewal.refresh(ownerInput,deps),/renewal_terminal_observation_superseded/);
 assert.equal(intent.closed_at,null,'a stale terminal observation cannot close a newer replacement state');
 changeIntentBeforeTerminalWrite=false;
 remoteStatus='completed';
 await assert.rejects(renewal.refresh(ownerInput,deps),/renewal_payment_requires_review/);
 assert.equal(intent.closed_at,null);
 assert.equal(s.renewal_charge_review_required,true,'a completed unactivated renewal must enter review');
 s.renewal_charge_review_required=false;
 intent=null;remoteStatus='created';s.review_required=false;s.provider_status='cancelled';
 s.cancelled_at=new Date().toISOString();
 const paidAnchor=s.paid_until;
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps),/ambiguous_timeout/);
 assert.equal(intent.previous_cancelled_at,s.cancelled_at);
 assert.equal((await renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.CONSENT},deps)).id,intent.id);
 await renewal.refresh({brandId:'client',userId:'owner'},deps);
 assert.equal(intent.cancel_requested_at,null,'the historical cancellation must not cancel the resume mandate');
 assert.equal(s.provider_status,'cancelled');
 remoteStatus='authenticated';
 const resumedPaid=await renewal.refresh({brandId:'client',userId:'owner'},deps);
 assert.ok(resumedPaid.activated_at);
 assert.equal(s.cancelled_at,null);
 assert.equal(s.paid_until,paidAnchor);
 intent=null;remoteStatus='created';s.provider_subscription_id='sub_old';s.provider_start_at=s.trial_ends_at;
 s.provider_status='cancelled';s.cancelled_at=new Date(now-86400000).toISOString();
 s.paid_until=new Date(now-3600000).toISOString();s.amount_paise=99900;s.currency='INR';
 const expiredUntil=s.paid_until;
 await assert.rejects(renewal.start({brandId:'client',userId:'owner',consentVersion:renewal.REACTIVATION_CONSENT},deps),/reactivation_unavailable/);
 process.env.NODE_ENV='staging';
 process.env.BILLING_TEST_EXPIRED_REACTIVATION_ENABLED='true';

 process.env.RAZORPAY_TEST_PLAN_IDS=JSON.stringify({'standard-test-v1':'plan_standard'});
 const targetCheckout={brandId:'client',userId:'owner',consentVersion:renewal.REACTIVATION_CONSENT,targetPlanId:'standard-test-v1'};
 const paidCheckout=await renewal.start(targetCheckout,deps);
 assert.equal(renewal.publicState(paidCheckout).amount,249900);
 await assert.rejects(renewal.start({...targetCheckout,targetPlanId:'growth-test-v1'},deps),/reactivation_plan_already_selected/);
 assert.equal(paidCheckout.provider_subscription_id,'sub_reactivation');
 assert.equal(renewal.publicState(paidCheckout).immediateCharge,true);
 const liveReactivation={...intent};
 const unpaidInvoice={id:'inv_UnpaidReactivation',subscription_id:'sub_reactivation',status:'issued',
  amount:249900,amount_paid:0,payment_id:null};
 intent.cancel_requested_at=new Date(now).toISOString();
 remoteStatus='cancelled';
 reactivationInvoices=[unpaidInvoice];
 await assert.rejects(renewal.refresh({brandId:'client',userId:'owner'},deps),/reactivation_invoice_closure_pending/);
 assert.equal(intent.closed_at,null);
 assert.ok(!s.renewal_charge_review_required);
 assert.equal(chargeReviewObservations.length,0);
 reactivationInvoices=[{...unpaidInvoice,amount_paid:10}];
 await assert.rejects(renewal.refresh({brandId:'client',userId:'owner'},deps),/reactivation_payment_requires_review/);
 assert.equal(s.renewal_charge_review_required,true);
 assert.deepEqual(chargeReviewObservations.map(({p_source,p_reason,p_invoice,p_payment})=>[p_source,p_reason,p_invoice,p_payment]),
  [['subscription_reactivation','payment_requires_review','inv_UnpaidReactivation',null]]);
 assert.equal(intent.closed_at,null);
 s.renewal_charge_review_required=false;
 reactivationInvoices=[{...unpaidInvoice,status:'cancelled'}];
 assert.ok((await renewal.refresh({brandId:'client',userId:'owner'},deps)).closed_at);
 assert.ok(!s.renewal_charge_review_required);
 intent=liveReactivation;
 reactivationInvoices=[];
 remoteStatus='authenticated';
 await renewal.refresh({brandId:'client',userId:'owner'},deps);
 assert.equal(s.paid_until,expiredUntil);
 assert.equal(s.provider_subscription_id,'sub_old');
 reactivationStart=Math.floor(now/1000);
 remoteStatus='active';
 reactivationInvoices=[{id:'inv_reactivation',subscription_id:'sub_reactivation',status:'paid',
  amount:249900,currency:'INR',payment_id:'pay_reactivation',order_id:'order_reactivation',
  paid_at:reactivationStart,billing_start:reactivationStart,billing_end:reactivationStart+30*86400}];
 assert.ok((await renewal.refresh({brandId:'client',userId:'owner'},deps)).activated_at);
 assert.equal(s.provider_subscription_id,'sub_reactivation');
 intent=null;remoteStatus='created';reactivationStart=null;reactivationInvoices=[];
 s.provider_subscription_id='sub_old';s.provider_start_at=s.trial_ends_at=new Date(now+3600000).toISOString();
 s.provider_status='cancelled';s.paid_until=null;s.cancelled_at=new Date(now).toISOString();
 const usedTrial=await renewal.start(targetCheckout,deps);
 assert.equal(usedTrial.previous_paid_until,null);
 reactivationStart=Math.floor(now/1000);
 remoteStatus='active';
 reactivationInvoices=[{id:'inv_reactivation',subscription_id:'sub_reactivation',status:'paid',
  amount:249900,currency:'INR',payment_id:'pay_reactivation',order_id:'order_reactivation',
  paid_at:reactivationStart,billing_start:reactivationStart,billing_end:reactivationStart+30*86400}];
 assert.ok((await renewal.refresh({brandId:'client',userId:'owner'},deps)).activated_at);


 intent=null;remoteStatus='created';reactivationInvoices=[];
 Object.assign(s,{provider_subscription_id:'sub_old',provider_status:'completed',cancel_requested_at:null,cancelled_at:null,
  paid_until:new Date(Math.floor(now/1000)*1000+10*86400000).toISOString(),provider_plan_id:'plan_standard',
  provider_start_at:new Date(now-60*86400000).toISOString(),trial_ends_at:new Date(now-60*86400000).toISOString(),
  plan_version:'standard-test-v1',amount_paise:249900,currency:'INR'});
 const scheduled=Date.parse(s.paid_until)/1000;
 const downgrade={brandId:'client',userId:'owner',consentVersion:renewal.DOWNGRADE_CONSENT,
  targetPlanId:'starter-test-v1',expectedPaidUntil:s.paid_until};
 await assert.rejects(renewal.start(downgrade,deps),/downgrade_unavailable/);
 process.env.BILLING_TEST_SCHEDULED_DOWNGRADE_ENABLED='true';
 process.env.RAZORPAY_TEST_PLAN_IDS=JSON.stringify({'starter-test-v1':'plan_starter'});
 const createsBeforeConsent=createCount;
 const movedBoundary=new Date((scheduled+86400)*1000).toISOString();
 await assert.rejects(renewal.start({...downgrade,expectedPaidUntil:undefined},deps),/downgrade_billing_date_changed/);
 await assert.rejects(renewal.start({...downgrade,expectedPaidUntil:movedBoundary},deps),/downgrade_billing_date_changed/);
 nextPaidUntil=movedBoundary;
 await assert.rejects(renewal.start(downgrade,deps),/downgrade_billing_date_changed/);
 assert.equal(s.paid_until,movedBoundary);
 assert.equal(intent,null,'reconciliation must not create a replacement under stale consent');
 assert.equal(createCount,createsBeforeConsent,'Razorpay must not receive a create without consent to the current date');
 s.paid_until=downgrade.expectedPaidUntil;
 await assert.rejects(renewal.start({...downgrade,targetPlanId:'standard-test-v1'},deps),/invalid_downgrade_plan/);
 const staged=await renewal.start(downgrade,deps);
 assert.equal(renewal.publicState(staged).scheduledDowngrade,true);
 assert.equal((await renewal.start(downgrade,deps)).id,staged.id);
 remoteStatus='authenticated';
 assert.equal(renewal.publicState(await renewal.refresh(downgrade,deps)).mandateAuthorized,true);
 assert.equal(s.provider_subscription_id,'sub_old');
 assert.equal(s.plan_version,'standard-test-v1');
 remoteStatus='pending';
 const scheduledFailureInvoice={id:'inv_Failed123',subscription_id:'sub_downgrade',status:'issued',
  amount:99900,amount_paid:0,amount_due:99900,currency:'INR',paid_at:null,
  billing_start:scheduled,billing_end:scheduled+30*86400};
 reactivationInvoices=[scheduledFailureInvoice];
 await renewal.refresh(downgrade,deps);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,null,'observing before the anchor cannot grant grace');
 const dueAnchor=Math.floor(now/1000)-3600;
 s.paid_until=intent.scheduled_start_at=new Date(dueAnchor*1000).toISOString();
 const dueInvoice={...scheduledFailureInvoice,billing_start:dueAnchor,billing_end:dueAnchor+30*86400};
 reactivationInvoices=[{...dueInvoice,amount_paid:10,amount_due:99890}];
 await renewal.refresh(downgrade,deps);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,null,'partial invoice evidence cannot grant grace');
 reactivationInvoices=[dueInvoice,{...dueInvoice,id:'inv_Duplicate123'}];
 await renewal.refresh(downgrade,deps);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,null,'ambiguous recurring invoice evidence cannot grant grace');
 reactivationInvoices=[dueInvoice];
 downgradePaidCount=1;
 await renewal.refresh(downgrade,deps);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,null,'a recorded charge cannot prove the first payment failed');
 downgradePaidCount=0;
 await renewal.refresh(downgrade,deps);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,dueInvoice.id);
 assert.equal(renewal.publicState(intent).paymentFailed,true);
 downgradePaidCount=1;
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null,'a fresh provider read reporting a debit must suppress recovery');
 downgradePaidCount=0;
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),'https://rzp.io/rzp/TestRecovery');
 assert.equal(await renewal.downgradeRecoveryLink({...downgrade,userId:'other'},deps),null);
 const priorTeamFlag=process.env.WORKSPACE_TEAM_STAGING_ENABLED;
 process.env.WORKSPACE_TEAM_STAGING_ENABLED='true';
 workspaceClaim='successor';
 intent.consenting_user_id='successor';
 const successorDowngrade={...downgrade,userId:'successor'};
 assert.equal(await renewal.downgradeRecoveryLink(successorDowngrade,deps),'https://rzp.io/rzp/TestRecovery');
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null,'former owner loses recovery even if still the historical payer');
 intent.consenting_user_id='owner';
 assert.equal(await renewal.downgradeRecoveryLink(successorDowngrade,deps),null,'successor cannot recover a mandate authorized by someone else');
 delete intent.consenting_user_id;
 if(priorTeamFlag===undefined)delete process.env.WORKSPACE_TEAM_STAGING_ENABLED;
 else process.env.WORKSPACE_TEAM_STAGING_ENABLED=priorTeamFlag;
 const previousAmount=s.amount_paise;
 s.amount_paise=123;
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null,'changed predecessor terms cannot expose a recovery link');
 s.amount_paise=previousAmount;
 s.subscription_refund_review_required=true;
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null);
 s.subscription_refund_review_required=false;
 downgradeShortUrl='https://rzp.io.evil.test/rzp/TestRecovery';
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null);
 downgradeShortUrl='https://rzp.io/rzp/TestRecovery';
 intent.cancel_requested_at=new Date().toISOString();
 assert.equal(await renewal.downgradeRecoveryLink(downgrade,deps),null);
 intent.cancel_requested_at=null;
 assert.equal(s.plan_version,'standard-test-v1');
 const beforeEvidence=s.paid_until;
 const reviewCount=chargeReviewObservations.length;
 downgradePaidCount=1;
 remoteStatus='cancelled';
 reactivationInvoices=[];
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 assert.equal(intent.closed_at,null,'a reported charge must be reconciled before the replacement closes');

 remoteStatus='active';
 downgradePaidCount=0;
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 reactivationInvoices=[dueInvoice];
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 downgradePaidCount=1;
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 assert.equal(downgradeObservations.at(-1).p_failed_invoice,null,'a newer active observation clears grace proof');
 reactivationInvoices=[{id:'inv_downgrade',subscription_id:'sub_downgrade',status:'paid',
  amount:99900,amount_paid:99900,currency:'INR',payment_id:'pay_downgrade',order_id:'order_downgrade',
  paid_at:dueAnchor,billing_start:dueAnchor,billing_end:dueAnchor+30*86400}];
 downgradePaidCount=0;
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 assert.equal(s.provider_subscription_id,'sub_old');
 assert.equal(s.paid_until,beforeEvidence);
 assert.equal(s.plan_version,'standard-test-v1');
 assert.equal(intent.activated_at,null);
 assert.equal(s.renewal_charge_review_required,false);
 assert.equal(chargeReviewObservations.length,reviewCount,'ordinary provider ordering must never create a finance hold');

 const beforeSettlement={...s};
 const pendingReplacement={...intent};
 const paidInvoice=reactivationInvoices[0];
 const extraIssuedInvoice={...dueInvoice,id:'inv_ExtraRecurring'};
 const extraPartialInvoice={...extraIssuedInvoice,id:'inv_ExtraPartial',status:'partially_paid',
  amount_paid:100,amount_due:99800,payment_id:'pay_ExtraPartial'};
 downgradePaidCount=1;
 reactivationInvoices=[paidInvoice,extraIssuedInvoice];
 await assert.rejects(renewal.refresh(downgrade,deps),/renewal_payment_evidence_pending/);
 assert.equal(intent.activated_at,null);
 assert.equal(s.renewal_charge_review_required,false);

 reactivationInvoices=[paidInvoice,{...extraIssuedInvoice,status:'cancelled'},{
  id:'inv_Authorization',subscription_id:'sub_downgrade',status:'paid',amount:500,amount_paid:500,currency:'INR'
 }];
 assert.ok((await renewal.refresh(downgrade,deps)).activated_at);
 assert.equal(s.plan_version,'starter-test-v1');
 assert.equal(chargeReviewObservations.length,reviewCount,'normal reconciliation needs no operator intervention');

 Object.assign(s,beforeSettlement);
 intent=pendingReplacement;
 reactivationInvoices=[paidInvoice,extraPartialInvoice];
 downgradePaidCount=0;
 await assert.rejects(renewal.refresh(downgrade,deps),/scheduled_downgrade_payment_requires_review/);
 assert.equal(intent.activated_at,null);
 assert.equal(s.provider_subscription_id,'sub_old');
 assert.equal(s.paid_until,beforeEvidence);
 assert.equal(s.plan_version,'standard-test-v1');
 assert.equal(s.renewal_charge_review_required,true);
 assert.equal(chargeReviewObservations.at(-1).p_invoice,extraPartialInvoice.id);
 assert.equal(chargeReviewObservations.pop().p_payment,extraPartialInvoice.payment_id);

 s.renewal_charge_review_required=false;
 downgradePaidCount=1;
 reactivationInvoices=[{...paidInvoice,paid_at:dueAnchor-1}];
 await assert.rejects(renewal.refresh(downgrade,deps),/scheduled_downgrade_payment_requires_review/);
 assert.equal(s.provider_subscription_id,'sub_old');
 assert.equal(s.paid_until,beforeEvidence);
 assert.equal(s.renewal_charge_review_required,true);
 assert.equal(chargeReviewObservations.pop().p_invoice,paidInvoice.id);
 s.renewal_charge_review_required=false;
 reactivationInvoices=[paidInvoice];
 downgradeAmountPaid=99899;
 await assert.rejects(renewal.refresh(downgrade,deps),/invoice_requires_review/);
 assert.equal(s.provider_subscription_id,'sub_old');
 assert.equal(s.renewal_charge_review_required,true);
 assert.deepEqual(chargeReviewObservations.map(({p_source,p_reason,p_invoice,p_payment})=>[p_source,p_reason,p_invoice,p_payment]),
  [['subscription_reactivation','payment_requires_review','inv_UnpaidReactivation',null],
   ['scheduled_downgrade','invoice_requires_review','inv_downgrade','pay_downgrade']]);
 s.renewal_charge_review_required=false;downgradeAmountPaid=99900;

 intent=null;remoteStatus='created';reactivationInvoices=[];
 Object.assign(s,{provider_subscription_id:'sub_old',provider_status:'active',cancel_requested_at:null,cancelled_at:null,
  paid_until:new Date(scheduled*1000).toISOString(),provider_plan_id:'plan_standard',
  provider_start_at:s.trial_ends_at,plan_version:'standard-test-v1',amount_paise:249900});
 const activeRequest={...downgrade,consentVersion:renewal.ACTIVE_DOWNGRADE_CONSENT};
 await assert.rejects(renewal.start(activeRequest,deps),/active_downgrade_unavailable/);
 process.env.BILLING_TEST_ACTIVE_DOWNGRADE_ENABLED='true';
 const priorCreates=createCount;
 await assert.rejects(renewal.start(activeRequest,deps),/predecessor_cancel_timeout/);
 assert.ok(intent.downgrade_handoff_started_at);
 assert.equal(createCount,priorCreates,'no create before provider closure');
 assert.equal(s.plan_version,'standard-test-v1');
 closeActiveHandoff=true;
 assert.ok((await renewal.start(activeRequest,deps)).provider_subscription_id);
 assert.equal(createCount,priorCreates+1);
 assert.equal(renewal.publicState(await renewal.start(activeRequest,deps)).predecessorClosed,true);
 assert.equal(createCount,priorCreates+1,'retry after claim never sends another create');
 assert.equal(s.plan_version,'standard-test-v1');
 const boundary=Math.floor(now/1000)-60;
 const iso=seconds=>new Date(seconds*1000).toISOString();
 const replacement={
  id:'first-renewal',subscription_id:s.id,old_provider_subscription_id:'sub_old',
  provider_subscription_id:'sub_firstRenewal',provider_plan_id:'plan_fixture',plan_version:'starter-test-v1',
  scheduled_start_at:iso(boundary),provider_status:'created',consent_version:renewal.CONSENT,
  activated_at:null,closed_at:null,cancel_requested_at:null,previous_cancel_requested_at:null,previous_cancelled_at:null
 };
 const invoice={
  id:'inv_firstRenewal',subscription_id:replacement.provider_subscription_id,payment_id:'pay_firstRenewal',
  order_id:'order_firstRenewal',status:'paid',amount:99900,amount_paid:99900,currency:'INR',
  billing_start:boundary,billing_end:boundary+30*86400,paid_at:boundary+2
 };
 const payment={
  id:invoice.payment_id,invoice_id:invoice.id,order_id:invoice.order_id,amount:invoice.amount,
  currency:'INR',status:'captured',amount_refunded:0
 };
 const resetFirstRenewal=()=>{
  Object.assign(s,{provider_subscription_id:'sub_old',provider_status:'completed',
   plan_version:replacement.plan_version,provider_plan_id:replacement.provider_plan_id,amount_paise:99900,currency:'INR',
   paid_until:iso(boundary),cancel_requested_at:null,cancelled_at:null,review_required:false});
  intent={...replacement};
  remoteStatus='active';
  firstRenewal={paidCount:1,history:{complete:true,items:[{...invoice}]},payment:{...payment}};
 };
 const owner={brandId:'client',userId:'owner'};
 resetFirstRenewal();
 firstRenewal.history.items=[];
 await assert.rejects(renewal.refresh(owner,deps),/renewal_payment_evidence_pending/);
 assert.equal(s.review_required,false,'a delayed invoice remains retryable');
 for(const corrupt of [
  fixture=>fixture.paidCount=2,
  fixture=>fixture.history.items.push({...invoice,id:'inv_extra'}),
  fixture=>fixture.history.items[0].billing_start--,
  fixture=>fixture.history.items[0].paid_at=boundary-1,
  fixture=>fixture.history.items[0].amount_paid--,
  fixture=>fixture.payment.amount_refunded=1,
  fixture=>fixture.payment.invoice_id='inv_other',
  fixture=>fixture.payment.order_id='order_other'
 ]){
  resetFirstRenewal();
  corrupt(firstRenewal);
  await assert.rejects(renewal.refresh(owner,deps),/renewal_payment_requires_review/);
  assert.equal(s.review_required,true);
  assert.equal(s.provider_subscription_id,'sub_old');
  assert.equal(recoveredRenewalPayment,null);
 }
 resetFirstRenewal();
 firstRenewal.history.complete=false;
 await assert.rejects(renewal.refresh(owner,deps),/invoice_list_requires_review/);
 assert.equal(recoveredRenewalPayment,null);
 resetFirstRenewal();
 process.env.AI_WALLET_FOUNDATION_ENABLED='true';
 assert.ok((await renewal.refresh(owner,deps)).activated_at);
 assert.equal(s.paid_until,iso(invoice.billing_end));
 assert.equal(s.trial_ends_at,new Date(now-60*86400000).toISOString());
 assert.equal(recoveredRenewalPayment.p_provider_paid_at,iso(invoice.paid_at));
 assert.equal(recoveredRenewalPayment.p_record_usage,true);
 assert.equal(await renewal.refresh(owner,deps),null);
 console.log('PASS renewal timeout recovery, verified first charge after missed authorization, and safe mandate switch');
})().catch(error=>{console.error(error);process.exitCode=1}).finally(()=>{billing.reconcile=originalReconcile;});
