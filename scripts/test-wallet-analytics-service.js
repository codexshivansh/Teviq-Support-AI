const assert=require('node:assert/strict');
const {analytics,dates}=require('../services/walletAnalytics.service');

const events=[
 {id:'1',brand_id:'a',usage_day:'2026-12-06',channel:'widget',status:'completed',total_tokens:80},
 {id:'2',brand_id:'a',usage_day:'2026-12-06',channel:'whatsapp',status:'completed',total_tokens:120},
 {id:'3',brand_id:'a',usage_day:'2026-12-07',channel:'instagram',status:'completed',total_tokens:60},
 {id:'4',brand_id:'a',usage_day:'2026-12-07',channel:'widget',status:'unknown',total_tokens:null},
 {id:'5',brand_id:'b',usage_day:'2026-12-06',channel:'widget',status:'completed',total_tokens:99999}
];
const db={from(table){
 const filters=[];
 const query={select(){return this;},eq(key,value){filters.push([key,'eq',value]);return this;},
  gte(key,value){filters.push([key,'gte',value]);return this;},
  lte(key,value){filters.push([key,'lte',value]);return this;},
  order(){return this;},range(start,end){this.slice=[start,end];return this;},
  maybeSingle(){this.single=true;return this;},
  then(resolve){
   let data=table==='billing_subscriptions'?
    [{id:'sub-a',brand_id:'a',owner_user_id:'owner-a'}]:events;
   data=data.filter(row=>filters.every(([key,op,value])=>{
    if(key==='created_at')return true;
    return op==='eq'?row[key]===value:op==='gte'?row[key]>=value:row[key]<=value;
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
 assert.equal(result.totalTokens,'260');
 assert.equal(result.completedRequests,3);
 assert.equal(result.pendingRequests,1);
 assert.deepEqual(result.channels,{widget:'80',whatsapp:'120',instagram:'60',unattributed:'0'});
 assert.deepEqual(result.daily,[{day:'2026-12-06',tokens:'200'},
  {day:'2026-12-07',tokens:'60'}]);
 const singleDay=await analytics({brandId:'a',userId:'owner-a',from:'2026-12-07',to:'2026-12-07'},{db});
 assert.equal(singleDay.totalTokens,'60');
 console.log('PASS wallet analytics: owner isolation, settled-only totals, channel and daily breakdown');
})().catch(error=>{console.error(error);process.exitCode=1});
