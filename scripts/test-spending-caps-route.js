const assert=require('node:assert/strict');
const express=require('express');
const metadata=require('../services/clerkMetadata.service');
metadata.getUserPublicMetadata=async()=>({brandId:'client'});
const service=require('../services/subscriptionBilling.service');
let policy=null;let lastArgs=null;
const db={
 from(table){
  const filters=[];
  const q={select(){return this;},eq(key,value){filters.push([key,value]);return this;},
   maybeSingle(){return this;},single(){return this;},
   then(resolve){
    const owned=filters.some(([key,value])=>key==='owner_user_id'&&value==='owner');
    const data=table==='billing_subscriptions'?(owned?{id:'subscription'}:null):policy;
    return Promise.resolve({data,error:null}).then(resolve);
   }};
  return q;
 },
 rpc:async(name,args)=>{
  assert.equal(name,'update_ai_spending_caps');lastArgs=args;
  policy={daily_cap_subpaise:args.p_daily,cycle_cap_subpaise:args.p_cycle,
   business_timezone:args.p_timezone,updated_at:new Date().toISOString()};
  return {data:null,error:null};
 }
};
service.dependencies=()=>({db});
(async()=>{
 process.env.NODE_ENV='test';process.env.BILLING_TEST_ENABLED='true';
 process.env.AI_TRIAL_METERING_ENABLED='true';
 const app=express();app.use(express.json());
 app.use((req,res,next)=>{req.auth={userId:req.get('x-test-user')||'owner'};next();});
 app.use('/subscriptions',require('../routes/subscriptions.routes'));
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const root=`http://127.0.0.1:${server.address().port}/subscriptions`;
 try{
  const put=(path,body,headers={})=>fetch(root+path,{method:'PUT',
   headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const valid={dailyCapSubpaise:0,cycleCapSubpaise:1000,businessTimezone:'Asia/Kolkata'};
  assert.equal((await fetch(root+'/other/spending-caps')).status,403);
  assert.equal((await put('/client/spending-caps',valid,{'x-test-user':'other'})).status,404);
  assert.equal((await put('/client/spending-caps',{...valid,dailyCapSubpaise:-1})).status,400);
  assert.equal((await put('/client/spending-caps',{...valid,dailyCapSubpaise:'0'})).status,400);
  assert.equal((await put('/client/spending-caps',{...valid,businessTimezone:'Invalid/Zone'})).status,400);
  assert.equal((await put('/client/spending-caps',valid)).status,200);
  assert.deepEqual(lastArgs,{p_brand:'client',p_actor:'owner',p_daily:0,p_cycle:1000,
   p_timezone:'Asia/Kolkata'});
  const read=await (await fetch(root+'/client/spending-caps')).json();
  assert.equal(read.spendingCaps.daily_cap_subpaise,0);
  console.log('PASS spending-cap owner isolation, validation, server-derived actor and readback');
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
})().catch(error=>{console.error(error);process.exitCode=1});
