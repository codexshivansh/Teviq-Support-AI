const assert=require('node:assert/strict');
const wallet=require('../services/walletRead.service');

const snapshot={
 mode:'active',graceEndsAt:null,prepaidUsageEligible:true,
 cycle:{id:'cycle',kind:'paid',startAt:'2026-12-01',endAt:'2027-01-01',includedAllowance:'1000',
  includedUsed:'200',includedReserved:'50',includedRemaining:'750'},
 balance:{availableSubpaise:'9007199254740993',reservedSubpaise:'1000'},
 spendingCaps:{dailyCapSubpaise:'0',cycleCapSubpaise:null,businessTimezone:'Asia/Kolkata'},
 spendingCapacity:{dailyRemainingSubpaise:'0',cycleRemainingSubpaise:null,dailyResetAt:'2026-12-20T18:30:00+00:00'},
 transactions:[{id:'entry',amount_subpaise:'-9007199254740993'}],
 usageAlerts:[{id:'alert'}],recharges:[]
};
const owner={brandId:'a',userId:'owner-a'};
const successor={brandId:'a',userId:'new-owner'};

function fixture({scope=owner,team=false,payload=snapshot,failure=null,role='owner'}={}){
 const calls=[];
 return {calls,db:{
  async rpc(name,args){
   calls.push(name);
   if(name==='workspace_team_role'){
    assert.deepEqual(args,{p_brand_id:scope.brandId,p_user_id:scope.userId});
    return {data:role,error:null};
   }
   assert.equal(name,'read_wallet_summary_snapshot');
   assert.deepEqual(args,{p_brand:scope.brandId,p_actor:scope.userId,p_team_scope:team});
   return {data:payload,error:failure};
  }
 }};
}

(async()=>{
 Object.assign(process.env,{
  NODE_ENV:'staging',SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture',
  RAZORPAY_KEY_SECRET:'fixture',WALLET_RECHARGE_TEST_BRAND:'a',BILLING_TEST_ENABLED:'true',
  WALLET_RECHARGE_TEST_ENABLED:'true',RAZORPAY_KEY_ID:'rzp_test_fixture',WALLET_RECHARGE_TAX_BPS:'0',
  AI_WALLET_RATE_SUBPAISE_PER_MILLION:'199000000'
 });
 delete process.env.WORKSPACE_TEAM_STAGING_ENABLED;
 const legacy=fixture();
 const state=await wallet.summary(owner,legacy);
 assert.deepEqual(state,{...snapshot,cycle:{id:'cycle',kind:'paid',startAt:'2026-12-01',endAt:'2027-01-01',
   allowanceCredits:'1',consumedCredits:'0.2',reservedCredits:'0.05',availableCredits:'0.75'},
   manualRechargeAvailable:true,prepaidRateSubpaisePerThousandCredits:'199000000'});
 assert.deepEqual(legacy.calls,['read_wallet_summary_snapshot']);
 const missing=fixture({payload:null});
 await assert.rejects(wallet.summary(owner,missing),/subscription_not_found/);
 const failure=new Error('snapshot_unavailable');
 await assert.rejects(wallet.summary(owner,fixture({failure})),error=>error===failure);
 delete process.env.WALLET_RECHARGE_TAX_BPS;
 assert.equal((await wallet.summary(owner,fixture())).manualRechargeAvailable,false);
 process.env.WALLET_RECHARGE_TAX_BPS='0';

 process.env.WORKSPACE_TEAM_STAGING_ENABLED='true';
 const team=fixture({scope:successor,team:true});
 assert.deepEqual(await wallet.summary(successor,team),state);
 assert.deepEqual(team.calls,['read_wallet_summary_snapshot','workspace_team_role']);
 await assert.rejects(wallet.summary(owner,fixture({team:true,role:null})),/workspace_access_denied/);
 const grace={...snapshot,mode:'grace',graceEndsAt:'2026-12-20T10:30:00+00:00',cycle:null};
 const graceState=await wallet.summary(successor,fixture({scope:successor,team:true,payload:grace}));
 assert.equal(graceState.graceEndsAt,'2026-12-20T10:30:00.000Z');
 assert.equal(graceState.manualRechargeAvailable,true);
 assert.equal(graceState.cycle,null);
 const expired={...grace,mode:'inactive',graceEndsAt:null,prepaidUsageEligible:false};
 const expiredState=await wallet.summary(successor,fixture({scope:successor,team:true,payload:expired}));
 assert.equal(expiredState.manualRechargeAvailable,false);
 assert.deepEqual(expiredState.balance,snapshot.balance);
 console.log('PASS wallet summary scope, SQL snapshot payload, runtime checkout controls, and final owner check');
})().catch(error=>{console.error(error);process.exitCode=1});
