const assert=require('node:assert/strict');
const {analytics,dates}=require('../services/walletAnalytics.service');

const events=[
 {id:'1',brand_id:'a',usage_day:'2026-12-06',channel:'widget',status:'completed',total_tokens:80},
 {id:'2',brand_id:'a',usage_day:'2026-12-06',channel:'whatsapp',status:'completed',total_tokens:120},
 {id:'3',brand_id:'a',usage_day:'2026-12-07',channel:'instagram',status:'completed',total_tokens:60},
 {id:'4',brand_id:'a',usage_day:'2026-12-07',channel:'widget',status:'unknown',total_tokens:null},
 {id:'5',brand_id:'b',usage_day:'2026-12-06',channel:'widget',status:'completed',total_tokens:99999},
 {id:'6',brand_id:'a',usage_day:'2026-12-07',channel:'widget',status:'completed',total_tokens:10}
];
const reservations=[
 {id:'1',brand_id:'a',status:'settled',actual_tokens:80,included_tokens_used:80,prepaid_tokens_used:0,credit_spent_subpaise:'0'},
 {id:'2',brand_id:'a',status:'settled',actual_tokens:120,included_tokens_used:50,prepaid_tokens_used:70,credit_spent_subpaise:'9007199254740993'},
 {id:'3',brand_id:'a',status:'settled',actual_tokens:60,included_tokens_used:null,prepaid_tokens_used:null,credit_spent_subpaise:null},
 {id:'5',brand_id:'b',status:'settled',actual_tokens:99999,included_tokens_used:99999,prepaid_tokens_used:0,credit_spent_subpaise:'0'}
];
const db={from(table){
 const filters=[];
 const query={select(columns){
  if(table==='ai_wallet_reservations')assert.ok(columns.split(',').includes('credit_spent_subpaise::text'));
  return this;
 },eq(key,value){filters.push([key,'eq',value]);return this;},
  in(key,values){filters.push([key,'in',values]);return this;},
  gte(key,value){filters.push([key,'gte',value]);return this;},
  lte(key,value){filters.push([key,'lte',value]);return this;},
  order(){return this;},range(start,end){this.slice=[start,end];return this;},
  maybeSingle(){this.single=true;return this;},
  then(resolve){
   let data=table==='billing_subscriptions'?
    [{id:'sub-a',brand_id:'a',owner_user_id:'owner-a'}]:
    table==='ai_wallet_reservations'?reservations:events;
   data=data.filter(row=>filters.every(([key,op,value])=>{
    if(key==='created_at')return true;
    return op==='eq'?row[key]===value:op==='in'?value.includes(row[key]):
      op==='gte'?row[key]>=value:row[key]<=value;
   }));
   if(this.slice)data=data.slice(this.slice[0],this.slice[1]+1);
   return Promise.resolve({data:this.single?(data[0]||null):data,error:null}).then(resolve);
  }};
 return query;
}};

(async()=>{
 assert.throws(()=>dates('2026-02-30','2026-03-01'),/invalid_date_range/);
 assert.throws(()=>dates('2026-01-01','2026-05-01'),/invalid_date_range/);
 await assert.rejects(analytics({brandId:'b',userId:'owner-a',from:'2026-12-06',to:'2026-12-07'},{db}),
  /subscription_not_found/);
 await assert.rejects(analytics({brandId:'a',userId:'other',from:'2026-12-06',to:'2026-12-07'},{db}),
  /subscription_not_found/);
 const result=await analytics({brandId:'a',userId:'owner-a',from:'2026-12-06',to:'2026-12-07'},{db});
 assert.equal(result.totalTokens,'270');
 assert.equal(result.completedRequests,4);
 assert.equal(result.pendingRequests,1);
 assert.deepEqual(result.funding,{includedTokens:'130',prepaidTokens:'70',
  unclassifiedTokens:'70',creditSpentSubpaise:'9007199254740993'});
 assert.deepEqual(result.channels,{widget:'90',whatsapp:'120',instagram:'60',unattributed:'0'});
 assert.deepEqual(result.daily,[{day:'2026-12-06',tokens:'200'},
  {day:'2026-12-07',tokens:'70'}]);
 const singleDay=await analytics({brandId:'a',userId:'owner-a',from:'2026-12-07',to:'2026-12-07'},{db});
 assert.equal(singleDay.totalTokens,'70');
 assert.equal(singleDay.funding.unclassifiedTokens,'70');
 reservations[1].actual_tokens=119;
 await assert.rejects(analytics({brandId:'a',userId:'owner-a',from:'2026-12-06',to:'2026-12-07'},{db}),
  /inconsistent_funded_usage/);
 reservations[1].actual_tokens=120;
 reservations[1].credit_spent_subpaise=Number('9007199254740993');
 await assert.rejects(analytics({brandId:'a',userId:'owner-a',from:'2026-12-06',to:'2026-12-07'},{db}),
  /inconsistent_funded_usage/);
 console.log('PASS wallet analytics: owner isolation, settled-only totals, channel and daily breakdown');
})().catch(error=>{console.error(error);process.exitCode=1});
