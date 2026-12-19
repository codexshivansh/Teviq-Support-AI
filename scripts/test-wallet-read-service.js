const assert=require('node:assert/strict');
const wallet=require('../services/walletRead.service');
const now=Date.now();
const subscription={id:'sub-a',brand_id:'a',owner_user_id:'owner-a',
 plan_version:'starter-test-v1',paid_until:new Date(now+86400000).toISOString()};
const cycle={id:'cycle-a',brand_id:'a',cycle_kind:'paid',
 period_start:new Date(now-86400000).toISOString(),
 period_end:new Date(now+86400000).toISOString(),
 included_allowance:1000,included_used:200,included_reserved:50};
function capacityRpc(args,expectedCycle='cycle-a'){
 assert.deepEqual(args,{p_brand:'a',p_cycle:expectedCycle});
 return {select(columns){assert.match(columns,/daily_remaining::text/);return this;},
  single(){return Promise.resolve({data:{daily_remaining:'0',cycle_remaining:null,daily_reset_at:new Date(now+86400000).toISOString()},error:null});}};
}
const exactColumns={
 ai_credit_accounts:['available_subpaise','reserved_subpaise'],
 ai_usage_cycles:['included_allowance','included_used','included_reserved'],
 ai_spending_policies:['daily_cap_subpaise','cycle_cap_subpaise'],
 ai_credit_ledger:['amount_subpaise'],
 ai_wallet_recharges:['net_paise','tax_paise','total_paise']
};
function usageAlertsRpc(args){
 assert.deepEqual(args,{p_brand:'a',p_owner:'owner-a'});
 return Promise.resolve({data:[{id:'alert-a',kind:'included_usage',threshold_percent:50,
  created_at:new Date(now).toISOString()}],error:null});
}
const db={
 from(table){
  const filters=[];
  const query={select(columns){
    if(columns!=='id')for(const column of exactColumns[table]||[])
     assert.ok(columns.split(',').includes(`${column}::text`));
    return this;
   },eq(key,value){filters.push([key,value]);return this;},
   lte(key,value){filters.push([key,`lte:${value}`]);return this;},
   gt(key,value){filters.push([key,`gt:${value}`]);return this;},
   order(){return this;},limit(){return this;},maybeSingle(){return this;},
   then(resolve){
    const brand=filters.find(([key])=>key==='brand_id')?.[1];
    const owner=filters.find(([key])=>key==='owner_user_id')?.[1];
    let data=null;
    if(brand==='a'&&table==='billing_subscriptions'&&owner==='owner-a')data=subscription;
    if(brand==='a'&&table==='billing_subscriptions'&&owner===undefined&&
     filters.some(([key,value])=>key==='workspace.claim.owner_user_id'&&value==='new-owner')&&
     filters.some(([key,value])=>key==='workspace.is_active'&&value===true))data=subscription;
    if(brand==='a'&&table==='ai_usage_cycles'&&
     Date.parse(cycle.period_start)<=now&&Date.parse(cycle.period_end)>now)data=cycle;
    if(brand==='a'&&table==='ai_credit_accounts')data={available_subpaise:'9007199254740993',
     reserved_subpaise:1000};
    if(brand==='a'&&table==='ai_spending_policies')data={daily_cap_subpaise:0,
     cycle_cap_subpaise:null,business_timezone:'Asia/Kolkata'};
    if(brand==='a'&&table==='ai_credit_ledger')data=[{id:'entry',amount_subpaise:'-9007199254740993'}];
    if(brand==='a'&&table==='ai_wallet_recharges')
     data=filters.some(([key])=>key==='review_required')?null:[];
    return Promise.resolve({data,error:null}).then(resolve);
   }};return query;
 },
 rpc(name,args){
  if(name==='workspace_team_role'){
   assert.deepEqual(args,{p_brand_id:'a',p_user_id:'new-owner'});
   return Promise.resolve({data:'owner',error:null});
  }
  if(name==='wallet_spending_capacity')return capacityRpc(args);
  if(name==='recent_wallet_usage_alerts')return usageAlertsRpc(args);
  return Promise.resolve({data:name==='billing_channel_allowed',error:null});
 }
};
(async()=>{
 process.env.NODE_ENV='staging';
 process.env.SUPABASE_URL='https://eqhuiejxacgjmgrbubgw.supabase.co';
 process.env.SUPABASE_SERVICE_ROLE_KEY='fixture';
 process.env.RAZORPAY_KEY_SECRET='fixture';
 process.env.WALLET_RECHARGE_TEST_BRAND='a';
 process.env.BILLING_TEST_ENABLED='true';
 process.env.WALLET_RECHARGE_TEST_ENABLED='true';
 process.env.RAZORPAY_KEY_ID='rzp_test_fixture';
 process.env.WALLET_RECHARGE_TAX_BPS='0';
 process.env.AI_WALLET_RATE_SUBPAISE_PER_MILLION='199000000';
 await assert.rejects(wallet.summary({brandId:'b',userId:'owner-a'},{db}),/subscription_not_found/);
 await assert.rejects(wallet.summary({brandId:'a',userId:'other'},{db}),/subscription_not_found/);
 const state=await wallet.summary({brandId:'a',userId:'owner-a'},{db});
 assert.deepEqual(state.usageAlerts.map(alert=>alert.id),['alert-a']);
 assert.equal(state.mode,'active');assert.equal(state.cycle.includedRemaining,'750');
 assert.equal(state.graceEndsAt,null);
 assert.equal(state.manualRechargeAvailable,true);
 assert.equal(state.spendingCapacity.dailyRemainingSubpaise,'0');
 assert.equal(state.prepaidRateSubpaisePerMillion,'199000000');
 assert.equal(state.balance.availableSubpaise,'9007199254740993');
 assert.equal(state.spendingCaps.dailyCapSubpaise,'0');
 assert.equal(state.prepaidSpendHold,false);
 assert.equal(state.transactions[0].amount_subpaise,'-9007199254740993');
 process.env.WORKSPACE_TEAM_STAGING_ENABLED='true';
 await assert.rejects(wallet.summary({brandId:'a',userId:'owner-a'},{db}),/subscription_not_found/);
 const transferred=await wallet.summary({brandId:'a',userId:'new-owner'},{db});
 assert.deepEqual(transferred.balance,state.balance);
 assert.deepEqual(transferred.usageAlerts,state.usageAlerts);
 delete process.env.WORKSPACE_TEAM_STAGING_ENABLED;
 cycle.period_end=new Date(now-1000).toISOString();
 subscription.paid_until=cycle.period_end;
 db.rpc=(name,args)=>{
  if(name==='wallet_spending_capacity')return capacityRpc(args,null);
  if(name==='recent_wallet_usage_alerts')return usageAlertsRpc(args);
  return Promise.resolve({data:name==='billing_grace_eligible',error:null});
 };
 const grace=await wallet.summary({brandId:'a',userId:'owner-a'},{db});
 assert.equal(grace.mode,'grace');assert.equal(grace.cycle,null,
  'previous included allowance must not appear as available in grace');
 assert.equal(grace.graceEndsAt,new Date(Date.parse(subscription.paid_until)+48*3600000).toISOString());
 subscription.paid_until=new Date(now-48*3600000-1000).toISOString();
 const expired=await wallet.summary({brandId:'a',userId:'owner-a'},{db});
 assert.equal(expired.mode,'inactive');
 assert.equal(expired.graceEndsAt,null);
 assert.equal(expired.manualRechargeAvailable,false);
 console.log('PASS wallet read: owner isolation, exact integer values, current cycle and grace display');
})().catch(error=>{console.error(error);process.exitCode=1});
