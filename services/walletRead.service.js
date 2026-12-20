const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
const {createClient}=require('@supabase/supabase-js');
const {configuredIndianWalletRate,configuredWalletRechargeTaxBps}=require('./walletPricing.service');
const {enabledForBrand:walletRechargeEnabled,quote:quoteRecharge,creditRechargeEnabled}=require('./walletRecharge.service');
const {creditOfferEnabled}=require('./creditBillingCatalog.service');
const {dates}=require('./walletAnalytics.service');

function enabled(){return process.env.BILLING_TEST_ENABLED==='true'&&process.env.NODE_ENV!=='production';}
function dependencies(){
 if(!enabled())throw new Error('wallet_read_unavailable');
 return {db:createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY)};
}
async function summary({brandId,userId},deps=dependencies()){
 const {db}=deps;
 const {data,error}=await db.rpc('read_wallet_summary_snapshot',{
  p_brand:brandId,p_actor:userId,p_team_scope:isWorkspaceTeamMode()
 });
 if(error)throw error;
 await assertCurrentBillingOwner(db,{brandId,userId});
 if(!data)throw new Error('subscription_not_found');
 let manualRechargeAvailable=false;
 if(data.prepaidUsageEligible&&walletRechargeEnabled(brandId)){
  try {quoteRecharge(10000);manualRechargeAvailable=true;} catch { /* A missing tax rate keeps checkout disabled. */ }
 }
 const configuredRate=configuredIndianWalletRate();
 return {
  ...data,
  graceEndsAt:data.graceEndsAt?new Date(data.graceEndsAt).toISOString():null,
  manualRechargeAvailable,
  prepaidRateSubpaisePerMillion:configuredRate===null?null:String(configuredRate)
 };
}
function creditReadEnabled(env=process.env){
 return env.BILLING_TEST_ENABLED==='true'&&creditOfferEnabled(env)&&isWorkspaceTeamMode(env);
}
async function readOwnerCredits({brandId,userId},operation,params,{db}){
 if(!creditReadEnabled())throw new Error('credit_read_unavailable');
 const {data,error}=await db.rpc(operation,{p_brand:brandId,p_actor:userId,...params});
 if(error)throw error;
 await assertCurrentBillingOwner(db,{brandId,userId});
 if(!data)throw new Error('subscription_not_found');
 return data;
}
async function creditBalance(target,deps=dependencies()){
 const data=await readOwnerCredits(target,'read_customer_credit_balance',{},deps);
 return {...data,manualRechargeAvailable:data.rechargeEligible&&!data.paymentReview&&
  creditRechargeEnabled(target.brandId)&&configuredWalletRechargeTaxBps()!==null};
}
async function creditUsage({brandId,userId,from,to},deps=dependencies()){
 if(typeof from!=='string'||typeof to!=='string')throw new Error('invalid_date_range');
 dates(from,to);
 return readOwnerCredits({brandId,userId},'read_customer_credit_usage',{p_from:from,p_to:to},deps);
}
async function creditSpending(target,deps=dependencies()){
 return readOwnerCredits(target,'read_customer_credit_spending',{},deps);
}
module.exports={enabled,dependencies,summary,creditReadEnabled,creditBalance,creditUsage,creditSpending};
