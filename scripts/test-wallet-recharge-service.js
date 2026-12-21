const assert=require('node:assert/strict');
const wallet=require('../services/walletRecharge.service');

const env={NODE_ENV:'staging',SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
 SUPABASE_SERVICE_ROLE_KEY:'fixture',BILLING_TEST_ENABLED:'true',WALLET_RECHARGE_TEST_ENABLED:'true',
 WALLET_RECHARGE_TEST_BRAND:'a',RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'};
assert.equal(wallet.enabledForBrand('a',env),true);
assert.equal(wallet.enabledForBrand('b',env),false);
for(const change of [{NODE_ENV:'production'},{NODE_ENV:'test'},{SUPABASE_URL:'https://foreign.supabase.co'},
 {RAZORPAY_KEY_ID:'rzp_live_fixture'},{RAZORPAY_KEY_SECRET:''},{WALLET_RECHARGE_TEST_BRAND:''}]){
 assert.equal(wallet.enabledForBrand('a',{...env,...change}),false);
}


process.env.WALLET_RECHARGE_TAX_BPS='1800';
assert.deepEqual(wallet.quote(10000),{netPaise:10000,taxPaise:1800,
 totalPaise:11800,currency:'INR',taxBps:1800});
assert.throws(()=>wallet.quote(9999),/minimum_recharge_100_rupees/);
assert.throws(()=>wallet.quote('10000'),/minimum_recharge_100_rupees/);
assert.deepEqual(wallet.quote(10001),{netPaise:10001,taxPaise:1800,
 totalPaise:11801,currency:'INR',taxBps:1800});
assert.throws(()=>wallet.quote(Number.MAX_SAFE_INTEGER),/invalid_recharge_amount/);
for(const invalid of ['', ' ', '0x10', '1e2', '10001']){
 process.env.WALLET_RECHARGE_TAX_BPS=invalid;
 assert.throws(()=>wallet.quote(10000),/wallet_tax_unconfigured/);
}
delete process.env.WALLET_RECHARGE_TAX_BPS;
assert.throws(()=>wallet.quote(10000),/wallet_tax_unconfigured/);
process.env.WALLET_RECHARGE_TAX_BPS='0';
assert.equal(wallet.quote(10000).totalPaise,10000);
assert.throws(()=>wallet.quote(922337203685478),/invalid_recharge_amount/);
process.env.WALLET_RECHARGE_TAX_BPS='1800';

let recharge=null;let createCalls=0;let posted=0;let duplicateCapture=false;let grace=false;let fullyRefunded=false;
let extraAttempt=false;let individualRefund=false;let individualStatus='captured';let individualReads=0;
let refundList=[];let closureAttempts=0;
let currentOwner='new-owner';let canRecharge=true;let paymentReview=false;
const subscription={id:'sub-local',brand_id:'a',owner_user_id:'owner-a',
 paid_until:new Date(Date.now()+86400000).toISOString()};
const db={
 from(table){
  let action='read',payload,filters=[];
  const q={
   select(){return this;},eq(k,v){filters.push([k,v]);return this;},in(k,v){filters.push([k,v]);return this;},
   maybeSingle(){return this;},single(){return this;},
   insert(value){action='insert';payload=value;return this;},
   update(value){action='update';payload=value;return this;},
   then(resolve){
    if(table==='billing_subscriptions')return Promise.resolve({data:filters.every(([k,v])=>subscription[k]===v)?subscription:null,error:null}).then(resolve);
    if(table!=='ai_wallet_recharges')throw new Error(`Unexpected table ${table}`);
    if(action==='insert')recharge={...payload,created_at:new Date().toISOString()};
    const matches=recharge&&filters.every(([k,v])=>k==='workspace.is_active'?v===true:
     k==='workspace.claim.owner_user_id'?v==='new-owner':
     Array.isArray(v)?v.includes(recharge[k]):recharge[k]===v);
    if(action==='update'&&matches)recharge={...recharge,...payload};
    const data=matches?recharge:null;
    return Promise.resolve({data,error:null}).then(resolve);
   }
  };return q;
 },
 rpc:async(name,args)=>{
  if(name==='workspace_team_role'){
   assert.equal(args.p_brand_id,'a');
   return {data:args.p_user_id===currentOwner?'owner':null,error:null};
  }
  if(name==='read_customer_credit_balance'){
   assert.deepEqual(args,{p_brand:'a',p_actor:'new-owner'});
   return {data:{rechargeEligible:canRecharge,paymentReview,pendingRechargeId:recharge.id},error:null};
  }
  if(name==='reserve_workspace_owner_recharge'||name==='reserve_workspace_owner_credit_recharge'){
   if(args.p_brand!=='a'||args.p_actor!=='new-owner')return {data:null,error:null};
   if(recharge)return {data:{outcome:'existing',recharge},error:null};
   recharge={id:args.p_recharge,brand_id:args.p_brand,owner_user_id:args.p_actor,status:'intent',currency:'INR',
    net_paise:args.p_net,tax_paise:args.p_tax,total_paise:args.p_total,
    credit_units:args.p_credit_units,credit_price_version:args.p_price_version,credit_tax_bps:args.p_tax_bps};
   return {data:{outcome:'reserved'},error:null};
  }
  if(name==='billing_grace_eligible'){
   assert.equal(args.p_brand,'a');
   return {data:grace&&args.p_channel==='widget',error:null};
  }
  if(name==='close_uncredited_wallet_recharge_refund'){
   assert.equal(args.p_recharge,recharge.id);
   assert.equal(args.p_brand,'a');
   assert.equal(args.p_payment,'pay_fixture');
   assert.equal(args.p_gross,11800);
   if(args.p_refund_ids===null){
    assert.equal(args.p_refund_paise,null);
    recharge={...recharge,review_required:true,review_reason:'uncredited_refund_pending'};
    return {data:'incomplete_processed_refunds'};
   }
   assert.deepEqual(args.p_refund_ids,['rfnd_first','rfnd_second']);
   assert.deepEqual(args.p_refund_paise,[100,11700]);
   closureAttempts++;
   recharge={...recharge,status:'refunded',provider_payment_id:args.p_payment,uncredited_refunded_at:new Date().toISOString(),review_required:false};
   return {data:'closed'};
  }
  assert.equal(name,'post_verified_wallet_recharge');
  assert.equal(args.p_amount,11800);posted++;recharge.status='paid';
  recharge.provider_payment_id=args.p_payment;return {data:'posted',error:null};
 }
};
const gateway={
 createOrder:async input=>{createCalls++;return {id:'order_fixture',receipt:input.id,
  amount:input.amount_paise,currency:input.currency};},
 order:async()=>({id:'order_fixture',receipt:recharge.id,amount:11800,
  amount_paid:11800,amount_due:0,currency:'INR',status:'paid',attempts:extraAttempt||duplicateCapture?2:1}),
 paymentsForOrder:async()=>[
  {id:'pay_fixture',order_id:'order_fixture',amount:11800,currency:'INR',
   status:fullyRefunded?'refunded':'captured',amount_refunded:fullyRefunded?11800:0},
  ...(duplicateCapture?[{id:'pay_second',order_id:'order_fixture',amount:11800,
   currency:'INR',status:'captured',amount_refunded:0}]:[])],
 payment:async id=>{
  individualReads++;
  return {id,order_id:'order_fixture',amount:11800,currency:'INR',status:individualStatus,
   captured:individualStatus==='captured',amount_refunded:individualStatus==='refunded'?11800:individualRefund?1800:0,
   refund_status:individualStatus==='refunded'?'full':individualRefund?'partial':null};
 },
 refundsForPayment:async id=>{assert.equal(id,'pay_fixture');return refundList;}
};
(async()=>{
 const deps={db,gateway};
 const correctQuote={netPaise:10000,expectedTotalPaise:11800,expectedTaxBps:1800};
 const createWithQuote=(patch={})=>wallet.create({brandId:'a',userId:'owner-a',...correctQuote,...patch},deps);
 await assert.rejects(createWithQuote({userId:'other'}),/workspace_not_owned/);
 await assert.rejects(createWithQuote({expectedTotalPaise:11799}),/recharge_quote_changed/);
 await assert.rejects(createWithQuote({expectedTaxBps:undefined}),/recharge_quote_changed/);
 process.env.WALLET_RECHARGE_TAX_BPS='1900';
 await assert.rejects(createWithQuote(),/recharge_quote_changed/);
 assert.equal(recharge,null);assert.equal(createCalls,0);
 process.env.WALLET_RECHARGE_TAX_BPS='1800';
 const created=await createWithQuote();
 assert.equal(created.status,'order_created');
 const repeated=await createWithQuote();
 assert.equal(repeated.id,created.id);assert.equal(createCalls,1);
 await assert.rejects(createWithQuote({netPaise:20000,expectedTotalPaise:23600}),/pending_recharge_exists/);
 recharge.review_required=true;
 await assert.rejects(createWithQuote(),/recharge_creation_requires_review/);
 assert.equal(createCalls,1);
 recharge.review_required=false;
 const read=(patch={})=>wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id,...patch},deps);
 extraAttempt=true;
 await assert.rejects(read(),/recharge_payment_verification_pending/);
 extraAttempt=false;
 await assert.rejects(read({expectedPaymentId:'pay_Different'}),/recharge_payment_verification_pending/);
 assert.equal(individualReads,0);
 assert.equal(recharge.review_required,false);
 individualStatus='authorized';
 await assert.rejects(read(),/recharge_payment_verification_pending/);
 individualStatus='captured';
 individualRefund=true;
 await assert.rejects(read(),/recharge_requires_review/);
 assert.equal(recharge.review_reason,'captured_payment_mismatch_or_refund');
 assert.equal(posted,0,'stale capture collection cannot fund a refunded order');
 recharge.review_required=false;
 individualRefund=false;
 const paid=await read({expectedPaymentId:'pay_fixture'});
 assert.equal(paid.status,'paid');assert.equal(posted,1);
 await wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps);
 assert.equal(posted,1);
 duplicateCapture=true;
 await assert.rejects(wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps),/recharge_requires_review/);
 assert.equal(recharge.review_required,true);
 assert.equal(recharge.review_reason,'duplicate_captured_payments');
 assert.equal(posted,1);
 duplicateCapture=false;
 fullyRefunded=true;
 recharge={...recharge,status:'order_created',provider_payment_id:null,review_required:false};
 await assert.rejects(wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps),/recharge_requires_review/);
 assert.equal(recharge.review_reason,'captured_payment_mismatch_or_refund');
 assert.equal(posted,1,'a fully refunded unposted order cannot add credit');
 recharge=null;
 subscription.paid_until=null;
 await assert.rejects(createWithQuote(),/paid_subscription_required/);
 subscription.paid_until=new Date(Date.now()-3600000).toISOString();
 await assert.rejects(createWithQuote(),/paid_subscription_required/);
 assert.equal(createCalls,1);
 grace=true;
 assert.equal((await createWithQuote()).status,'order_created');
 assert.equal(createCalls,2);
 Object.assign(process.env,env);
 fullyRefunded=false;
 const empty={recovered:0,pending:0,errors:0};
 process.env.NODE_ENV='production';
 assert.equal(await wallet.reconcileOpenRecharge(),null,'production must stop before accessing its dependencies');
 process.env.NODE_ENV='staging';
 process.env.WALLET_RECHARGE_TEST_BRAND='b';
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),empty,'the staging worker cannot resolve a different tenant');
 process.env.WALLET_RECHARGE_TEST_BRAND='a';
 extraAttempt=true;
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,pending:1});
 extraAttempt=false;
 const originalOwner=recharge.owner_user_id;
 recharge.owner_user_id='unverified-owner';
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,errors:1});
 recharge.owner_user_id=originalOwner;
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,recovered:1});
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),empty);
 assert.equal(createCalls,2,'missed capture recovery does not create another provider order');
 assert.equal(posted,2,'a second scheduler pass leaves the verified credit untouched');
 recharge={...recharge,status:'order_created',provider_payment_id:null,review_required:true,review_reason:'processed_refund_webhook'};
 fullyRefunded=true;
 individualStatus='refunded';
 const first={id:'rfnd_first',payment_id:'pay_fixture',currency:'INR',status:'processed',amount:100};
 const second={...first,id:'rfnd_second',amount:11700};
 refundList=[first,{...second,status:'pending'}];
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,pending:1});
 assert.equal(closureAttempts,0);
 refundList=[first,second];
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,recovered:1});
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),empty);
 assert.equal(closureAttempts,1);
 await assert.rejects(wallet.refreshForWorkspaceOwner({brandId:'a',userId:'owner-a',rechargeId:recharge.id},deps),/recharge_not_found/);
 await assert.rejects(wallet.refreshForWorkspaceOwner({brandId:'b',userId:'new-owner',rechargeId:recharge.id},deps),/recharge_not_found/);
 const currentOwnerRecharge=await wallet.refreshForWorkspaceOwner({brandId:'a',userId:'new-owner',rechargeId:recharge.id},deps);
 assert.equal(currentOwnerRecharge.status,'refunded');
 assert.equal(currentOwnerRecharge.owner_user_id,'owner-a');
 const refunded=await wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:recharge.id,expectedPaymentId:'pay_fixture'},deps);
 assert.equal(refunded.status,'refunded');
 assert.ok(refunded.uncredited_refunded_at);
 await assert.rejects(wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:recharge.id,expectedPaymentId:'pay_Different'},deps),/recharge_payment_verification_pending/);
 assert.equal(posted,2,'refunded uncredited payments never add principal');
 process.env.WORKSPACE_TEAM_STAGING_ENABLED='true';
 process.env.WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED='true';
 recharge=null;
 await assert.rejects(createWithQuote(),/workspace_not_owned/);
 assert.equal(createCalls,2);
 const [createdBySuccessor,retry]=await Promise.allSettled([
  createWithQuote({userId:'new-owner'}),createWithQuote({userId:'new-owner'})
 ]);
 assert.equal(createdBySuccessor.value.owner_user_id,'new-owner');
 assert.match(retry.reason.message,/recharge_creation_requires_review/);
 assert.equal(createCalls,3);
 assert.equal((await createWithQuote({userId:'new-owner'})).id,createdBySuccessor.value.id);
 fullyRefunded=false;
 individualStatus='captured';
 assert.deepEqual(await wallet.reconcileOpenRecharge(deps),{...empty,recovered:1});
 assert.equal(recharge.owner_user_id,'new-owner');
 assert.equal(subscription.owner_user_id,'owner-a');
 console.log('PASS recharge service: quote, owner isolation, one order, verified capture and refresh idempotency');
 let attempts=[];let orderChanges={};let onProviderRead=()=>{};
 const creditDeps={db,gateway:{...gateway,
  paymentsForOrder:async id=>{assert.equal(id,'order_fixture');return attempts;},
  order:async id=>{
   onProviderRead();
   return {entity:'order',id,receipt:recharge.id,amount:11741,amount_paid:0,amount_due:11741,currency:'INR',
    status:attempts.length?'attempted':'created',attempts:attempts.length,...orderChanges};
  }
 }};
 const createCredits=(patch={})=>wallet.createCreditRecharge({brandId:'a',userId:'new-owner',credits:500,
  expectedPriceVersion:'credit-recharge-inr-test-v1',expectedTotalPaise:11741,expectedTaxBps:1800,...patch},creditDeps);
 Object.assign(process.env,env,{
  ISOLATED_TEST_SUPABASE_URL:env.SUPABASE_URL,
  PRODUCTION_SUPABASE_URL:'https://apiqffvbwumuwgiutexr.supabase.co',
  CREDIT_BILLING_OFFER_TEST_ENABLED:'true'
 });
 await assert.rejects(createCredits(),/wallet_recharge_unavailable/);
 process.env.CREDIT_BILLING_MANUAL_RECHARGE_TEST_ENABLED='true';
 await assert.rejects(createCredits({brandId:'b'}),/wallet_recharge_unavailable/);
 await assert.rejects(createCredits({credits:499}),/invalid_credit_quantity/);
 await assert.rejects(createCredits({expectedTotalPaise:1}),/recharge_quote_changed/);
 await assert.rejects(createCredits({expectedPriceVersion:'older'}),/recharge_quote_changed/);
 recharge=null;
 await assert.rejects(createCredits({userId:'owner-a'}),/workspace_not_owned/);
 const [creditOrder,creditRetry]=await Promise.allSettled([createCredits(),createCredits()]);
 assert.equal(creditOrder.value.credit_units,500000);
 assert.equal(creditOrder.value.net_paise,9950);
 assert.equal(creditOrder.value.total_paise,11741);
 assert.match(creditRetry.reason.message,/recharge_creation_requires_review/);
 assert.equal((await createCredits()).id,creditOrder.value.id);
 assert.equal(createCalls,4);
 const resume=(patch={})=>wallet.resumeCreditRecharge({brandId:'a',userId:'new-owner',rechargeId:creditOrder.value.id,...patch},creditDeps);
 assert.equal((await resume()).provider_order_id,'order_fixture');
 const failed={entity:'payment',id:'pay_failed',order_id:'order_fixture',amount:11741,currency:'INR',
  status:'failed',captured:false,amount_refunded:0,refund_status:null};
 attempts=[failed];
 assert.equal((await resume()).id,creditOrder.value.id);
 for(const invalid of [{status:'created'},{status:'authorized'},{status:'captured',captured:true},
  {status:'refunded',amount_refunded:11741,refund_status:'full'},{currency:'USD'},{amount:1},
  {order_id:'order_other'},{captured:true},{refund_status:undefined}]){
  attempts=[{...failed,...invalid}];
  await assert.rejects(resume(),/recharge_checkout_unavailable/);
  await assert.rejects(createCredits(),/recharge_checkout_unavailable/,'exact quote replay must check the provider too');
 }
 attempts=[failed,failed];
 await assert.rejects(resume(),/recharge_checkout_unavailable/);
 attempts=[];
 for(const invalid of [{entity:undefined},{attempts:1},{receipt:'different'},{id:'order_other'},
  {amount_paid:11741,status:'paid',amount_due:0},{status:'attempted'}]){
  orderChanges=invalid;
  await assert.rejects(resume(),/recharge_checkout_unavailable/);
 }
 orderChanges={};
 await assert.rejects(resume({brandId:'b'}),/wallet_recharge_unavailable/);
 await assert.rejects(resume({userId:'owner-a'}),/workspace_access_denied/);
 await assert.rejects(resume({rechargeId:'other'}),/recharge_not_found/);
 const saved={...recharge};
 for(const invalid of [{owner_user_id:'former-owner'},{status:'paid'},{review_required:true},
  {provider_payment_id:'pay_fixture'},{credit_units:undefined}]){
  recharge={...saved,...invalid};
  await assert.rejects(resume(),/recharge_(not_found|checkout_unavailable)/);
 }
 recharge=saved;
 canRecharge=false;
 await assert.rejects(resume(),/recharge_checkout_unavailable/);
 canRecharge=true;
 paymentReview=true;
 await assert.rejects(resume(),/recharge_checkout_unavailable/);
 paymentReview=false;
 onProviderRead=()=>{currentOwner='successor';};
 await assert.rejects(resume(),/workspace_access_denied/);
 currentOwner='new-owner';
 onProviderRead=()=>{recharge={...saved,status:'paid'};};
 await assert.rejects(resume(),/recharge_checkout_unavailable/);
 onProviderRead=()=>{recharge={...saved,credit_units:501000};};
 recharge=saved;
 await assert.rejects(resume(),/recharge_checkout_unavailable/);
 onProviderRead=()=>{};
 recharge=saved;
 assert.equal(recharge.status,'order_created');
 assert.equal(posted,3,'only the earlier capture verifications posted credits');
 recharge.credit_units=501000;
 await assert.rejects(createCredits(),/pending_recharge_exists/);
 assert.equal(createCalls,4);
 console.log('PASS quantity recharge gates, server price checks and shared no-duplicate order path');
})().catch(error=>{console.error(error);process.exitCode=1});
