const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
const {createClient}=require('@supabase/supabase-js');
const {configuredIndianWalletRate}=require('./walletPricing.service');
const {enabledForBrand:walletRechargeEnabled,quote:quoteRecharge}=require('./walletRecharge.service');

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
module.exports={enabled,dependencies,summary};
