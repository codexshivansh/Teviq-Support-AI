const assert=require('node:assert/strict');
const wallet=require('../services/walletRecharge.service');

process.env.WALLET_RECHARGE_TAX_BPS='1800';
assert.deepEqual(wallet.quote(10000),{netPaise:10000,taxPaise:1800,
 totalPaise:11800,currency:'INR',taxBps:1800});
assert.throws(()=>wallet.quote(9999),/minimum_recharge_100_rupees/);
assert.throws(()=>wallet.quote('10000'),/minimum_recharge_100_rupees/);
assert.deepEqual(wallet.quote(10001),{netPaise:10001,taxPaise:1800,
 totalPaise:11801,currency:'INR',taxBps:1800});
assert.throws(()=>wallet.quote(Number.MAX_SAFE_INTEGER),/invalid_recharge_amount/);

let recharge=null;let createCalls=0;let posted=0;let duplicateCapture=false;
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
    const matches=recharge&&filters.every(([k,v])=>Array.isArray(v)?v.includes(recharge[k]):recharge[k]===v);
    if(action==='update'&&matches)recharge={...recharge,...payload};
    const data=matches?recharge:null;
    return Promise.resolve({data,error:null}).then(resolve);
   }
  };return q;
 },
 rpc:async(name,args)=>{
  assert.equal(name,'post_verified_wallet_recharge');
  assert.equal(args.p_amount,11800);posted++;recharge.status='paid';
  recharge.provider_payment_id=args.p_payment;return {data:'posted',error:null};
 }
};
const gateway={
 createOrder:async input=>{createCalls++;return {id:'order_fixture',receipt:input.id,
  amount:input.amount_paise,currency:input.currency};},
 order:async()=>({id:'order_fixture',receipt:recharge.id,amount:11800,
  amount_paid:11800,amount_due:0,currency:'INR',status:'paid'}),
 paymentsForOrder:async()=>[
  {id:'pay_fixture',order_id:'order_fixture',amount:11800,currency:'INR',status:'captured',amount_refunded:0},
  ...(duplicateCapture?[{id:'pay_second',order_id:'order_fixture',amount:11800,
   currency:'INR',status:'captured',amount_refunded:0}]:[])]
};
(async()=>{
 const deps={db,gateway};
 await assert.rejects(wallet.create({brandId:'a',userId:'other',netPaise:10000},deps),/workspace_not_owned/);
 const created=await wallet.create({brandId:'a',userId:'owner-a',netPaise:10000},deps);
 assert.equal(created.status,'order_created');
 const repeated=await wallet.create({brandId:'a',userId:'owner-a',netPaise:10000},deps);
 assert.equal(repeated.id,created.id);assert.equal(createCalls,1);
 await assert.rejects(wallet.create({brandId:'a',userId:'owner-a',netPaise:20000},deps),/pending_recharge_exists/);
 const paid=await wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps);
 assert.equal(paid.status,'paid');assert.equal(posted,1);
 await wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps);
 assert.equal(posted,1);
 duplicateCapture=true;
 await assert.rejects(wallet.refresh({brandId:'a',userId:'owner-a',rechargeId:created.id},deps),/recharge_requires_review/);
 assert.equal(recharge.review_required,true);
 assert.equal(recharge.review_reason,'duplicate_captured_payments');
 assert.equal(posted,1);
 console.log('PASS recharge service: quote, owner isolation, one order, verified capture and refresh idempotency');
})().catch(error=>{console.error(error);process.exitCode=1});
