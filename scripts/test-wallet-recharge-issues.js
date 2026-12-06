const assert=require('node:assert/strict');
const {listWalletRechargeIssues}=require('../services/walletRechargeIssues.service');
const now=Date.now();
const rows=[
 {id:'review',brand_id:'a',net_paise:10000,tax_paise:1800,total_paise:11800,
  currency:'INR',status:'paid',review_required:true,review_reason:'processed_refund_webhook',
  created_at:new Date(now-86400000).toISOString(),updated_at:new Date(now).toISOString()},
 {id:'stuck',brand_id:'b',net_paise:20000,tax_paise:3600,total_paise:23600,
  currency:'INR',status:'intent',review_required:false,
  created_at:new Date(now-10*60000).toISOString()},
 {id:'pending',brand_id:'c',net_paise:10000,tax_paise:1800,total_paise:11800,
  currency:'INR',status:'order_created',review_required:false,
  created_at:new Date(now-26*3600000).toISOString(),updated_at:new Date(now-25*3600000).toISOString()},
 {id:'recent-order',brand_id:'e',net_paise:10000,tax_paise:1800,total_paise:11800,
  currency:'INR',status:'order_created',review_required:false,
  created_at:new Date(now-26*3600000).toISOString(),updated_at:new Date(now-60000).toISOString()},
 {id:'recent',brand_id:'d',net_paise:10000,tax_paise:1800,total_paise:11800,
  currency:'INR',status:'intent',review_required:false,
  created_at:new Date(now-60000).toISOString()}
];
const db={from(table){
 assert.equal(table,'ai_wallet_recharges');
 const filters=[];let max=100;
 const q={select(){return this;},eq(k,v){filters.push(row=>row[k]===v);return this;},
  lt(k,v){filters.push(row=>row[k]<v);return this;},order(){return this;},
  limit(n){max=n;return this;},then(resolve){return Promise.resolve({data:rows.filter(row=>filters.every(f=>f(row))).slice(0,max),error:null}).then(resolve);}};
 return q;
}};
(async()=>{
 const result=await listWalletRechargeIssues(db,now);
 assert.deepEqual(result.issues.map(issue=>issue.rechargeId),['pending','review','stuck']);
 assert.equal(result.issues.find(issue=>issue.rechargeId==='review').reason,'processed_refund_webhook');
 assert.equal(result.issues.find(issue=>issue.rechargeId==='stuck').reason,'provider_order_creation_unresolved');
 assert.equal(result.issues.find(issue=>issue.rechargeId==='pending').reason,'payment_pending_over_24h');
 assert.equal(result.truncated,false);
 console.log('PASS admin wallet queue: refund review, ambiguous order and stale pending payment');
})().catch(error=>{console.error(error);process.exitCode=1});
