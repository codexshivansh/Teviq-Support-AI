const assert=require('node:assert/strict');
const {markProcessedRefundForReview}=require('../services/walletRefundReview.service');
let row={id:'recharge-a',provider_payment_id:'pay_fixture',status:'paid',
 review_required:false};
const db={from(table){
 assert.equal(table,'ai_wallet_recharges');
 let action='read',patch,filters=[];
 const q={select(){return this;},eq(key,value){filters.push([key,value]);return this;},
  maybeSingle(){return this;},update(value){action='update';patch=value;return this;},
  then(resolve){
   const match=filters.every(([key,value])=>row[key]===value);
   if(action==='update'&&match)row={...row,...patch};
   return Promise.resolve({data:action==='read'&&match?{id:row.id}:null,error:null}).then(resolve);
  }};return q;
}};
(async()=>{
 assert.equal(await markProcessedRefundForReview({event:'refund.failed'},db),false);
 assert.equal(row.review_required,false);
 const event={event:'refund.processed',payload:{refund:{entity:{status:'processed',
  payment_id:'pay_fixture'}}}};
 assert.equal(await markProcessedRefundForReview(event,db),true);
 assert.equal(row.review_required,true);
 assert.equal(row.review_reason,'processed_refund_webhook');
 assert.equal(await markProcessedRefundForReview(event,db),true,'replay is harmless');
 await assert.rejects(markProcessedRefundForReview({event:'refund.processed',
  payload:{refund:{entity:{status:'processed',payment_id:'bad'}}}},db),/invalid_refund_payment/);
 console.log('PASS refund review handler marks matching paid recharge idempotently');
})().catch(error=>{console.error(error);process.exitCode=1});
