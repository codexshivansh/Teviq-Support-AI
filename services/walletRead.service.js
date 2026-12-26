const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
const {createClient}=require('@supabase/supabase-js');
const {configuredIndianWalletRate,configuredWalletRechargeTaxBps}=require('./walletPricing.service');
const {enabledForBrand:walletRechargeEnabled,quote:quoteRecharge,creditRechargeEnabled}=require('./walletRecharge.service');
const {creditOfferEnabled}=require('./creditBillingCatalog.service');
const {dates}=require('./walletAnalytics.service');
const {formatCustomerCredits}=require('./customerCreditPresentation');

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
 const {cycle}=data;
 const commercialFields=['planId','mode','prepaidUsageEligible','balance','prepaidSpendHold',
  'spendingCapacity','spendingCaps','usageAlerts','transactions','recharges'];
 return {
  ...Object.fromEntries(commercialFields.filter(field=>Object.hasOwn(data,field)).map(field=>[field,data[field]])),
  cycle:cycle ? {
   id:cycle.id,startAt:cycle.startAt,endAt:cycle.endAt,kind:cycle.kind,
   allowanceCredits:formatCustomerCredits(cycle.includedAllowance),
   consumedCredits:formatCustomerCredits(cycle.includedUsed),
   reservedCredits:formatCustomerCredits(cycle.includedReserved),
   availableCredits:formatCustomerCredits(cycle.includedRemaining)
  } : null,
  graceEndsAt:data.graceEndsAt?new Date(data.graceEndsAt).toISOString():null,
  manualRechargeAvailable,
  prepaidRateSubpaisePerThousandCredits:configuredRate===null?null:String(configuredRate)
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

async function sharedCreditUsage({ brandId, userId, from, to }, { db } = dependencies()) {
  if (!creditReadEnabled()) throw new Error('credit_read_unavailable');
  if (typeof from !== 'string' || typeof to !== 'string') throw new Error('invalid_date_range');
  dates(from, to);

  const { data, error } = await db.rpc('read_shared_workspace_credit_usage', {
    p_brand: brandId, p_actor: userId, p_from: from, p_to: to
  });
  if (error) throw error;
  const access = await db.rpc('workspace_team_read_allowed', {
    p_brand_id: brandId, p_user_id: userId, p_permission: 'analytics.read'
  });
  if (access.error) throw access.error;
  if (access.data !== true) throw new Error('workspace_access_denied');
  if (!data) throw new Error('subscription_not_found');
  return data;
}
async function creditSpending(target,deps=dependencies()){
 return readOwnerCredits(target,'read_customer_credit_spending',{},deps);
}
function readHistoryCursor(cursor){
 if(cursor===undefined)return {p_before_at:null,p_before_id:null};
 if(typeof cursor!=='string'||!/^[-_A-Za-z0-9]{1,384}$/.test(cursor))throw new Error('invalid_history_cursor');
 try{
  const [time,id,...extra]=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'));
  if(extra.length||typeof time!=='string'||typeof id!=='string'||
   !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(time)||
   !Number.isFinite(Date.parse(time))||!/^[-_A-Za-z0-9:]{1,192}$/.test(id))throw new Error('invalid_history_cursor');
  return {p_before_at:time,p_before_id:id};
 }catch{throw new Error('invalid_history_cursor');}
}
async function creditBillingHistory({brandId,userId,cursor},deps=dependencies()){
 const params=readHistoryCursor(cursor);
 let snapshot;
 try{snapshot=await readOwnerCredits({brandId,userId},'read_customer_credit_billing_history',params,deps);}
 catch(error){
  if(params.p_before_at&&['22007','22008'].includes(error.code))throw new Error('invalid_history_cursor');
  throw error;
 }
 const entries=snapshot.entries.slice(0,25);
 const last=entries.at(-1);
 return {entries,next:snapshot.entries.length>25
  ? Buffer.from(JSON.stringify([last.occurredAt,last.id])).toString('base64url') : null};
}
async function creditNotifications(target,deps=dependencies()){
 return readOwnerCredits(target,'read_customer_credit_notifications',{},deps);
}
async function updateCreditNotifications({brandId,userId,usage,payments},deps=dependencies()){
 if(typeof usage!=='boolean'||typeof payments!=='boolean')throw new Error('invalid_credit_notification_preferences');
 return readOwnerCredits({brandId,userId},'update_customer_credit_notifications',{p_usage:usage,p_payments:payments},deps);
}
module.exports={enabled,dependencies,summary,creditReadEnabled,creditBalance,creditUsage,sharedCreditUsage,creditSpending,creditBillingHistory,
 creditNotifications,updateCreditNotifications};
