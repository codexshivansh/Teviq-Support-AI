const assert=require('node:assert/strict');
const {once}=require('node:events');
const express=require('express');
require('@supabase/supabase-js').createClient=()=>db;
const metadata=require('../services/clerkMetadata.service');
const billing=require('../services/subscriptionBilling.service');
const {createSubscriptionGateway}=require('../services/subscriptionGateway.service');

const brand='credit-payment-method-qa';
const owner='owner';
const member='member';
const now=Math.floor(Date.now()/1000)*1000;
const iso=at=>new Date(at).toISOString();
const due=now-86400000;
const later=now+7*86400000;
const initial={
 id:'credit-fixture',brand_id:brand,owner_user_id:owner,plan_version:'credit-subscription-inr-v1',
 provider_plan_id:'plan_CreditFixture',provider_subscription_id:'sub_CreditFixture',
 provider_start_at:iso(due),trial_ends_at:iso(due),provider_status:'active',paid_until:iso(later),
 currency:'INR',amount_paise:99900,access_started_at:iso(due-72*3600000),
 credit_trial_units:250000,cancel_requested_at:null,cancelled_at:null,retry_required:false,
 review_required:false,renewal_charge_review_required:false,subscription_refund_review_required:false
};
const row={
 subscription_id:initial.id,provider_subscription_id:initial.provider_subscription_id,
 invoice_id:'inv_CreditFixture',payment_id:'pay_CreditFixture',amount_paise:99900,
 provider_paid_at:iso(due),period_start:iso(due),period_end:iso(later),created_at:iso(due+1000)
};
const paidInvoice={
 id:row.invoice_id,subscription_id:row.provider_subscription_id,payment_id:row.payment_id,
 currency:'INR',amount:99900,amount_paid:99900,status:'paid',order_id:'order_CreditFixture',
 billing_start:due/1000,billing_end:later/1000
};
const paid={
 id:row.payment_id,entity:'payment',invoice_id:row.invoice_id,order_id:paidInvoice.order_id,
 amount:99900,currency:'INR',status:'captured',captured:true,method:'card',card_id:'card_Fixture',
 card:{id:'card_Fixture',entity:'card',last4:'0291',network:'Visa',name:'private-card-name'},
 email:'private@example.com',contact:'private-phone',vpa:'private-vpa',token_id:'private-token'
};
const merchant={entity:'methods',upi:true,recurring:{
 card:{credit:['Visa']},emandate:{HDFC:{auth_types:['netbanking'],name:'private-issuer-name'}}
}};
const initialRemote={
 id:initial.provider_subscription_id,entity:'subscription',plan_id:initial.provider_plan_id,quantity:1,start_at:due/1000,
 status:'active',payment_method:'card',has_scheduled_changes:false,customer_id:'private-customer',
 current_start:due/1000,current_end:later/1000,charge_at:later/1000,ended_at:null,paid_count:1,remaining_count:11,
 short_url:'https://rzp.io/rzp/CreditRecovery'
};
let subscription,ledger,activatedReplacement,openReplacement,currentOwner,remote,invoice,payment,methods,providerGate,history,providerReads;
function reset(){
 subscription={...initial};
 ledger=[{...row}];
 activatedReplacement=null;
 openReplacement=null;
 currentOwner=owner;
 remote={...initialRemote};
 invoice={...paidInvoice};
 payment={...paid};
 methods=merchant;
 providerGate=null;
 history=[];
 providerReads=[];
}
reset();
metadata.getUserPublicMetadata=async()=>({brandId:brand});
const db={
 rpc(name,args){
  assert.equal(name,'workspace_team_role');
  return Promise.resolve({ data:args.p_brand_id===brand&&args.p_user_id===currentOwner?'owner':null,error:null });
 },
 from(table){
  const filters=[];
  let columns=[];
  const query={
   select(fields){columns=fields.split(',workspace:')[0].split(',');return this;},
   eq(key,value){filters.push(item=>key==='workspace.is_active'?value===true:
    key==='workspace.claim.owner_user_id'?value===currentOwner:item[key]===value);return this;},
   is(key,value){filters.push(item=>item[key]===value);return this;},
   not(key,op,value){assert.equal(op,'is');filters.push(item=>item[key]!==value);return this;},
   order(){return this;},
   limit(){return this;},
   maybeSingle(){return this;},
   then(resolve){
    const rows=table==='billing_subscriptions'?[subscription]:table==='billing_subscription_payments'?ledger:
     [activatedReplacement,openReplacement].filter(Boolean);
    const row=rows.find(item=>filters.every(match=>match(item)));
    const projected=row?Object.fromEntries(columns.map(key=>[key,row[key]])):null;
    return Promise.resolve({data:projected,error:null}).then(resolve);
   }
  };
  return query;
 }
};
const gateway={
 keyId:'rzp_test_Fixture',
 async get(id){
  providerReads.push(['subscription',id]);
  assert.equal(id,initial.provider_subscription_id);
  const result={...remote};
  if(providerGate){
   providerGate.entered.resolve();
   await providerGate.release.promise;
  }
  return result;
 },
 async invoice(id){providerReads.push(['invoice',id]);return invoice;},
 async paymentWithCard(id){providerReads.push(['payment',id]);return payment;},
 async recurringMethods(){providerReads.push(['methods']);return methods;},
 async invoices(id){providerReads.push(['invoice_history',id]);return {complete:true,items:history};}
};
billing.dependencies=()=>({db,gateway});
const {readCreditDebitSchedule}=require('../services/creditPaymentMethod.service');
Object.assign(process.env,{
 NODE_ENV:'staging',BILLING_TEST_ENABLED:'true',CREDIT_BILLING_OFFER_TEST_ENABLED:'true',
 WORKSPACE_TEAM_STAGING_ENABLED:'true',CREDIT_SUBSCRIPTION_TEST_ENABLED:'true',CREDIT_SUBSCRIPTION_TEST_BRAND:brand,
 SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',ISOLATED_TEST_SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
 PRODUCTION_SUPABASE_URL:'https://apiqffvbwumuwgiutexr.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture'
});

async function main(){
 const app=express();
 app.use((req,res,next)=>{
  req.auth={userId:req.get('x-test-user')||owner,sessionType:req.get('x-test-demo')?'demo':'clerk'};
  next();
 });
 app.use('/wallet',require('../routes/walletRead.routes'));
 const server=app.listen(0,'127.0.0.1');
 await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}/wallet/`;
 const read=(actor=owner,workspace=brand,checkout=false,demo=false)=>fetch(base+workspace+'/credit-payment-method'+(checkout?'/card-checkout':''),{
  method:checkout?'POST':'GET',headers:{'x-test-user':actor,...(demo?{'x-test-demo':'true'}:{})},signal:AbortSignal.timeout(5000)
 });
 const loadSchedule=(actor=owner,workspace=brand)=>fetch(base+workspace+'/credit-debit-schedule',{
  headers:{'x-test-user':actor},signal:AbortSignal.timeout(5000)
 });
 const target={brandId:brand,userId:owner};
 const renewal={nextDebit:{kind:'renewal',at:iso(later)}};
 try{
  process.env.CREDIT_BILLING_OFFER_TEST_ENABLED='false';
  assert.equal((await read()).status,503);
  assert.equal((await loadSchedule()).status,503);
  process.env.CREDIT_BILLING_OFFER_TEST_ENABLED='true';
  assert.equal((await read(member)).status,403);
  assert.equal((await read(owner,'different-workspace')).status,403);
  assert.equal((await read(owner,brand,false,true)).status,403);
  assert.equal((await loadSchedule(member)).status,403);
  assert.equal((await loadSchedule(owner,'different-workspace')).status,403);
  assert.equal(providerReads.length,0);

  const schedule=await loadSchedule();
  assert.equal(schedule.status,200);
  assert.equal(schedule.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await schedule.json(),renewal);
  assert.deepEqual(providerReads,[['subscription',initial.provider_subscription_id]]);
  const summary=await read();
  assert.equal(summary.status,200);
  assert.equal(summary.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await summary.json(),{status:'active',method:'card',lastPayment:{method:'card',paidAt:iso(due),
   last4:'0291',network:'Visa'},...renewal,supportedMethods:['card','emandate'],managedByOtherOwner:false,recoveryUrl:null,canChangeCard:true});
  const checkout=await read(owner,brand,true);
  assert.equal(checkout.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await checkout.json(),{keyId:'rzp_test_Fixture',subscriptionId:initial.provider_subscription_id});

  for(const changed of [
   {charge_at:due/1000}, {charge_at:(later+1000)/1000}, {charge_at:String(later/1000)},
   {current_end:(later-1000)/1000}, {current_start:later/1000}, {current_end:String(later/1000)}, {has_scheduled_changes:true},
   {ended_at:now/1000}, {remaining_count:0}, {paid_count:0}, {status:'paused'}
  ]){
   reset();
   Object.assign(remote,changed);
   assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  }
  for(const changed of [
   {cancel_requested_at:iso(now)}, {cancelled_at:iso(now)}, {retry_required:true},
   {review_required:true}, {renewal_charge_review_required:true}, {subscription_refund_review_required:true},
   {paid_until:iso(later+1000)}
  ]){
   reset();
   Object.assign(subscription,changed);
   assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  }
  reset();
  ledger=[];
  assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  ledger=[{...row,period_end:iso(later+1000)}];
  assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  ledger=[{...row,amount_paise:row.amount_paise+1}];
  assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  reset();
  openReplacement={id:'replacement',subscription_id:subscription.id,activated_at:null,closed_at:null};
  assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  assert.equal((await (await read()).json()).nextDebit,null);
  reset();
  assert.deepEqual(await readCreditDebitSchedule(target,{db,gateway:{...gateway,keyId:'rzp_live_Fixture'}}),{nextDebit:null});
  assert.equal(providerReads.length,0);

  reset();
  const first=now+72*3600000;
  subscription={...subscription,provider_status:'authenticated',provider_start_at:iso(first),trial_ends_at:iso(first),
   paid_until:null,access_started_at:iso(now)};
  remote={...remote,status:'authenticated',start_at:first/1000,charge_at:first/1000,
   current_start:null,current_end:null,paid_count:0};
  ledger=[];
  const firstDebit={kind:'first_charge',at:iso(first)};
  assert.deepEqual(await (await loadSchedule()).json(),{nextDebit:firstDebit});
  assert.deepEqual((await (await read()).json()).nextDebit,firstDebit);
  subscription.access_started_at=iso(now+1000);
  assert.deepEqual(await readCreditDebitSchedule(target),{nextDebit:null});
  reset();

  for(const mismatch of [
   {...paid,invoice_id:'inv_Other'}, {...paid,order_id:'order_Other'}, {...paid,amount:99901},
   {...paid,status:'authorized',captured:false},{...paid,currency:'USD'}
  ]){
   payment=mismatch;
   assert.equal((await (await read()).json()).lastPayment,null);
  }
  payment={...paid,card:{...paid.card,id:'card_Other'}};
  assert.deepEqual((await (await read()).json()).lastPayment,{method:'card',paidAt:iso(due)});
  payment={...paid,card:{...paid.card,network:'private-holder',last4:'0291'}};
  assert.deepEqual((await (await read()).json()).lastPayment,{method:'card',paidAt:iso(due),last4:'0291'});
  invoice={...paidInvoice,subscription_id:'sub_Different'};
  assert.equal((await (await read()).json()).lastPayment,null);

  reset();
  remote={...remote,payment_method:'upi'};
  methods={...merchant,recurring:{...merchant.recurring,upi:true}};
  const upi=await read();
  const upiText=await upi.text();
  assert.doesNotMatch(upiText,/private|card_Fixture|pay_CreditFixture|inv_CreditFixture/);
  const upiSummary=JSON.parse(upiText);
  assert.equal(upiSummary.method,'upi');
  assert.equal(upiSummary.lastPayment.method,'card');
  assert.equal(upiSummary.canChangeCard,false);
  assert.deepEqual(upiSummary.supportedMethods,['card','upi','emandate']);
  assert.equal((await read(owner,brand,true)).status,409);

  reset();
  currentOwner='successor';
  const previousPayer=await (await read('successor')).json();
  assert.equal(previousPayer.managedByOtherOwner,true);
  assert.equal(previousPayer.method,null);
  assert.equal(previousPayer.lastPayment,null);
  assert.equal(previousPayer.nextDebit,null);
  providerReads=[];
  assert.deepEqual(await (await loadSchedule('successor')).json(),{nextDebit:null});
  assert.equal(providerReads.length,0);
  assert.equal((await read('successor',brand,true)).status,409);
  activatedReplacement={id:'activated',subscription_id:subscription.id,provider_subscription_id:subscription.provider_subscription_id,
   activated_at:iso(due),closed_at:null,consenting_user_id:'successor'};
  assert.equal((await read('successor',brand,true)).status,200);

  reset();
  subscription.provider_status='pending';
  subscription.paid_until=iso(due);
  remote={...remote,status:'pending'};
  assert.equal((await (await read()).json()).recoveryUrl,initialRemote.short_url);
  openReplacement={id:'replacement',subscription_id:subscription.id,activated_at:null,closed_at:null};
  assert.equal((await (await read()).json()).recoveryUrl,null);
  openReplacement=null;
  remote.short_url='https://rzp.io.evil/rzp/CreditRecovery';
  assert.equal((await (await read()).json()).recoveryUrl,null);
  remote.short_url=initialRemote.short_url;
  subscription.paid_until=null;
  ledger=[];
  assert.equal((await (await read()).json()).recoveryUrl,null,'A first-charge recovery requires a matching outstanding invoice');
  history=[{...paidInvoice,payment_id:null,status:'issued',amount_paid:0,amount_due:99900}];
  assert.equal((await (await read()).json()).recoveryUrl,initialRemote.short_url);
  assert.equal((await read(owner,brand,true)).status,409);

  reset();
  remote.has_scheduled_changes=true;
  assert.equal((await read(owner,brand,true)).status,409);
  remote.has_scheduled_changes=false;
  openReplacement={id:'replacement',subscription_id:subscription.id,activated_at:null,closed_at:null};
  assert.equal((await read(owner,brand,true)).status,409);
  process.env.CREDIT_SUBSCRIPTION_TEST_BRAND='other-isolated-workspace';
  openReplacement=null;
  assert.equal((await read(owner,brand,true)).status,409);
  process.env.CREDIT_SUBSCRIPTION_TEST_BRAND=brand;

  for(const change of ['owner','mandate','cancellation','observation']){
   reset();
   providerGate={entered:Promise.withResolvers(),release:Promise.withResolvers()};
   const request=read(owner,brand,change!=='owner');
   try{
    await Promise.race([providerGate.entered.promise,request.then(result=>{
     throw new Error('Payment method request ended before the provider lookup: '+result.status);
    })]);
    if(change==='owner')currentOwner='successor';
    if(change==='mandate')subscription.provider_subscription_id='sub_Replacement';
    if(change==='cancellation')subscription.cancel_requested_at=iso(now);
    if(change==='observation')subscription.last_checked_at=iso(now);
   }finally{providerGate.release.resolve();}
   const rejected=await request;
   assert.equal(rejected.status,change==='owner'?403:409);
   assert.doesNotMatch(await rejected.text(),/rzp_test|0291|sub_CreditFixture/);
  }
  for(const change of ['owner','replacement','cancellation']){
   reset();
   providerGate={entered:Promise.withResolvers(),release:Promise.withResolvers()};
   const request=loadSchedule();
   try{
    await Promise.race([providerGate.entered.promise,request.then(result=>{
     throw new Error('Schedule request ended before the provider lookup: '+result.status);
    })]);
    if(change==='owner')currentOwner='successor';
    if(change==='replacement')openReplacement={id:'replacement',subscription_id:subscription.id,activated_at:null,closed_at:null};
    if(change==='cancellation')subscription.cancel_requested_at=iso(now);
   }finally{providerGate.release.resolve();}
   const response=await request;
   assert.equal(response.status,{owner:403,replacement:200,cancellation:409}[change]);
   if(change==='replacement')assert.deepEqual(await response.json(),{nextDebit:null});
   else assert.doesNotMatch(await response.text(),/sub_CreditFixture|nextDebit/);
  }
 }finally{
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
 }

 const calls=[];
 const stub=createSubscriptionGateway({keyId:'rzp_test_Fixture',keySecret:'private-secret',fetchImpl:async(url,options)=>{
  calls.push({url,method:options.method,authorization:options.headers.Authorization,redirect:options.redirect});
  return {ok:true,json:async()=>({})};
 }});
 await stub.recurringMethods();
 await stub.paymentWithCard('pay_Valid');
 assert.deepEqual(calls[0],{url:'https://api.razorpay.com/v1/methods',method:'GET',
  authorization:'Basic '+Buffer.from('rzp_test_Fixture:').toString('base64'),redirect:'error'});
 assert.equal(calls[1].method,'GET');
 assert.equal(new URL(calls[1].url).searchParams.get('expand[]'),'card');
 assert.throws(()=>stub.paymentWithCard('pay_Fixture?secret=wrong'),/invalid_payment/);
 console.log('PASS owner- and payer-scoped payment details, verified debit schedule, Razorpay recovery, staged card checkout and stale state denial');
}

main().catch(error=>{console.error(error);process.exitCode=1;});
