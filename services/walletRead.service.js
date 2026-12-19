const {readOwnerSubscription,assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
const {createClient}=require('@supabase/supabase-js');
const {configuredIndianWalletRate}=require('./walletPricing.service');
const {enabledForBrand:walletRechargeEnabled,quote:quoteRecharge}=require('./walletRecharge.service');

function enabled(){return process.env.BILLING_TEST_ENABLED==='true'&&process.env.NODE_ENV!=='production';}
function dependencies(){
 if(!enabled())throw new Error('wallet_read_unavailable');
 return {db:createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY)};
}
async function result(query){const {data,error}=await query;if(error)throw error;return data;}
function integerString(value){
 if(typeof value==='string'&&/^-?\d+$/.test(value))return value;
 if(Number.isSafeInteger(value))return String(value);
 throw new Error('unsafe_wallet_amount');
}
async function summary({brandId,userId},deps=dependencies()){
 const {db}=deps;
 const subscription=await result(readOwnerSubscription(db,{brandId,userId},'id,paid_until,plan_version,owner_user_id'));
 if(!subscription)throw new Error('subscription_not_found');
 const now=Date.now();
 const [account,activeCycle,policy,ledger,recharges,spendHold,alerts]=await Promise.all([
  result(db.from('ai_credit_accounts').select('available_subpaise::text,reserved_subpaise::text')
   .eq('brand_id',brandId).maybeSingle()),
  result(db.from('ai_usage_cycles').select('id,period_start,period_end,cycle_kind,included_allowance::text,included_used::text,included_reserved::text')
   .eq('brand_id',brandId).lte('period_start',new Date(now).toISOString())
   .gt('period_end',new Date(now).toISOString()).maybeSingle()),
  result(db.from('ai_spending_policies').select('daily_cap_subpaise::text,cycle_cap_subpaise::text,business_timezone,updated_at')
   .eq('brand_id',brandId).maybeSingle()),
  result(db.from('ai_credit_ledger').select('id,entry_type,amount_subpaise::text,reference,created_at')
   .eq('brand_id',brandId).order('created_at',{ascending:false}).limit(50)),
  result(db.from('ai_wallet_recharges').select('id,net_paise::text,tax_paise::text,total_paise::text,status,review_required,created_at,paid_at,uncredited_refunded_at')
   .eq('brand_id',brandId).order('created_at',{ascending:false}).limit(20)),
  result(db.from('ai_wallet_recharges').select('id').eq('brand_id',brandId)
   .eq('status','paid').eq('review_required',true).limit(1).maybeSingle()),
  result(db.rpc('recent_wallet_usage_alerts',{p_brand:brandId,p_owner:subscription.owner_user_id??userId}))
 ]);
 const allowed=activeCycle && (await Promise.all(['widget','whatsapp','instagram'].map(channel=>
  result(db.rpc('billing_channel_allowed',{p_brand:brandId,p_channel:channel}))))).some(Boolean);
 const active=!!activeCycle&&!!allowed;
 const grace= !active && subscription.paid_until&&
  Date.parse(subscription.paid_until)<=now&&
  Date.parse(subscription.paid_until)+48*3600000>now&&
  (await Promise.all(['widget','whatsapp','instagram'].map(channel=>
   result(db.rpc('billing_grace_eligible',{p_brand:brandId,p_channel:channel}))))).some(Boolean);
 const cycle=active?activeCycle:null;
 const paid=Date.parse(subscription.paid_until)>now;
 let capacity=null;
 if((paid||grace)&&policy&&(policy.daily_cap_subpaise!==null||policy.cycle_cap_subpaise!==null)){
  const previousCycle=grace && policy.cycle_cap_subpaise!==null ? await result(db.from('ai_usage_cycles').select('id')
   .eq('brand_id',brandId).eq('subscription_id',subscription.id).eq('cycle_kind','paid')
   .eq('period_end',subscription.paid_until).maybeSingle()) : null;
  capacity=await result(db.rpc('wallet_spending_capacity',{p_brand:brandId,p_cycle:cycle?.id??previousCycle?.id??null})
   .select('daily_remaining::text,cycle_remaining::text,daily_reset_at').single());
 }
 let manualRechargeAvailable=false;
 if((paid||grace)&&walletRechargeEnabled(brandId)){
  try {quoteRecharge(10000);manualRechargeAvailable=true;} catch { /* A missing tax rate keeps checkout disabled. */ }
 }
 const configuredRate=configuredIndianWalletRate();
 await assertCurrentBillingOwner(db,{brandId,userId});
 return {
  planId:subscription.plan_version,
  mode:active?'active':grace?'grace':'inactive',
  graceEndsAt:grace?new Date(Date.parse(subscription.paid_until)+48*3600000).toISOString():null,
  manualRechargeAvailable,
  prepaidUsageEligible:paid||Boolean(grace),
  prepaidRateSubpaisePerMillion:configuredRate===null?null:String(configuredRate),
  cycle:cycle?{id:cycle.id,startAt:cycle.period_start,endAt:cycle.period_end,
   kind:cycle.cycle_kind,includedAllowance:integerString(cycle.included_allowance),
   includedUsed:integerString(cycle.included_used),
   includedReserved:integerString(cycle.included_reserved),
   includedRemaining:(BigInt(integerString(cycle.included_allowance))-
    BigInt(integerString(cycle.included_used))-
    BigInt(integerString(cycle.included_reserved))).toString()}:null,
  balance:{availableSubpaise:integerString(account?.available_subpaise??0),
   reservedSubpaise:integerString(account?.reserved_subpaise??0)},
  prepaidSpendHold:!!spendHold,
  spendingCapacity:capacity?{
   dailyRemainingSubpaise:capacity.daily_remaining===null?null:integerString(capacity.daily_remaining),
   cycleRemainingSubpaise:capacity.cycle_remaining===null?null:integerString(capacity.cycle_remaining),
   dailyResetAt:capacity.daily_reset_at
  }:null,
  spendingCaps:{dailyCapSubpaise:policy?.daily_cap_subpaise===null||!policy?
   null:integerString(policy.daily_cap_subpaise),
   cycleCapSubpaise:policy?.cycle_cap_subpaise===null||!policy?
   null:integerString(policy.cycle_cap_subpaise),
   businessTimezone:policy?.business_timezone||'Asia/Kolkata',updatedAt:policy?.updated_at||null},
  usageAlerts:alerts||[],
  transactions:(ledger||[]).map(row=>({...row,amount_subpaise:integerString(row.amount_subpaise)})),
  recharges:(recharges||[]).map(row=>({...row,net_paise:integerString(row.net_paise),
   tax_paise:integerString(row.tax_paise),total_paise:integerString(row.total_paise)}))
 };
}
module.exports={enabled,dependencies,summary};
