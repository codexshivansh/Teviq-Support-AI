const {randomUUID}=require('node:crypto');
const {createClient}=require('@supabase/supabase-js');
const {createBillingGateway}=require('./billingGateway.service');
const {fullProcessedRefundArgs}=require('./razorpayRefundEvidence.service');
const {configuredWalletRechargeTaxBps}=require('./walletPricing.service');
const {creditOfferEnabled,quoteCreditRecharge,unitsPerCredit}=require('./creditBillingCatalog.service');

const STAGING_SUPABASE_URL = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const PAYMENT_STATES = new Set(['created', 'authorized', 'captured', 'refunded', 'failed']);
const REFUND_REVIEW_REASONS = new Set(['processed_refund_webhook','captured_payment_mismatch_or_refund','uncredited_refund_pending']);

function enabled(env=process.env){
 return env.NODE_ENV==='staging' && env.SUPABASE_URL?.replace(/\/$/,'')===STAGING_SUPABASE_URL &&
  Boolean(env.SUPABASE_SERVICE_ROLE_KEY) && env.BILLING_TEST_ENABLED==='true' &&
  env.WALLET_RECHARGE_TEST_ENABLED==='true' && Boolean(env.WALLET_RECHARGE_TEST_BRAND) &&
  /^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID||'') && Boolean(env.RAZORPAY_KEY_SECRET);
}
function enabledForBrand(brandId,env=process.env){
 return enabled(env) && brandId===env.WALLET_RECHARGE_TEST_BRAND;
}
function creditRechargeEnabled(brandId,env=process.env){
 return env.CREDIT_BILLING_MANUAL_RECHARGE_TEST_ENABLED==='true' &&
  enabledForBrand(brandId,env) && creditOfferEnabled(env);
}
function quote(netPaise){
 const taxBps=configuredWalletRechargeTaxBps();
 if(taxBps===null)throw new Error('wallet_tax_unconfigured');
 if(!Number.isSafeInteger(netPaise)||netPaise<10000)throw new Error('minimum_recharge_100_rupees');
 const taxPaiseBig=(BigInt(netPaise)*BigInt(taxBps)+5000n)/10000n;
 const totalPaiseBig=BigInt(netPaise)+taxPaiseBig;
 // Each net paise becomes 10,000 subpaise in the bigint wallet ledger.
 if(totalPaiseBig>BigInt(Number.MAX_SAFE_INTEGER)||BigInt(netPaise)*10000n>9223372036854775807n)
  throw new Error('invalid_recharge_amount');
 const taxPaise=Number(taxPaiseBig);
 const totalPaise=Number(totalPaiseBig);
 return {netPaise,taxPaise,totalPaise,currency:'INR',taxBps};
}
function dependencies(){
 if(!enabled())throw new Error('wallet_recharge_unavailable');
 return {db:createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY),
  gateway:createBillingGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET})};
}
async function result(query){const {data,error}=await query;if(error)throw error;return data;}
async function rechargeMutation(db,operation,args,platformOperatorUserId){
 if(platformOperatorUserId==null)return result(db.rpc(operation,args));
 const state=await result(db.rpc(operation+'_as_platform_owner',{...args,p_operator:platformOperatorUserId}));
 if(state==='platform_owner_required')throw new Error(state);
 return state;
}
async function requireReview(db,row,reason,platformOperatorUserId){
 if(platformOperatorUserId==null){
  await result(db.from('ai_wallet_recharges').update({review_required:true,
   review_reason:reason,updated_at:new Date().toISOString()}).eq('id',row.id).eq('status',row.status).eq('review_required',false));
 }else{
  await rechargeMutation(db,'mark_wallet_recharge_recovery_review',{
   p_recharge:row.id,p_brand:row.brand_id,p_status:row.status,p_reason:reason
  },platformOperatorUserId);
 }
 throw new Error('recharge_requires_review');
}
function canInspectRefund(row){
 return row.status==='order_created' && REFUND_REVIEW_REASONS.has(row.review_reason);
}
async function closeRefundedRecharge(row,payment,{db,gateway},platformOperatorUserId){
 const identity={p_recharge:row.id,p_brand:row.brand_id,p_order:row.provider_order_id,
  p_payment:payment.id,p_gross:payment.amount,p_currency:payment.currency};
 const save=refunds=>rechargeMutation(db,'close_uncredited_wallet_recharge_refund',
  {...identity,...refunds},platformOperatorUserId);
 let state=await save({p_refund_ids:null,p_refund_paise:null});
 if(state==='incomplete_processed_refunds'){
  const refunds=fullProcessedRefundArgs(await gateway.refundsForPayment(payment.id),payment);
  if(!refunds)throw new Error('recharge_payment_verification_pending');
  state=await save(refunds);
 }
 if(!['closed','already_closed'].includes(state))throw new Error('recharge_requires_review');
 return result(db.from('ai_wallet_recharges').select('*').eq('id',row.id).single());
}
async function ownerSubscription(db,brandId,userId){
 return result(db.from('billing_subscriptions').select('id,paid_until')
  .eq('brand_id',brandId).eq('owner_user_id',userId).maybeSingle());
}
function workspaceOwnerRechargeEnabled(brandId){
 return require('../config/env').workspaceTransferEnabled(process.env,brandId) &&
  require('../middleware/workspacePermission.middleware').isWorkspaceTeamMode();
}
function quoteSubscription(db,brandId,userId){
 return workspaceOwnerRechargeEnabled(brandId)
  ? result(require('./subscriptionOwnerRead.service').readOwnerSubscription(db,{brandId,userId},'id,paid_until'))
  : ownerSubscription(db,brandId,userId);
}
async function ensureRechargeEligible(db,subscription,brandId){
 if(!subscription?.paid_until)throw new Error('paid_subscription_required');
 if(Date.parse(subscription.paid_until)>Date.now())return;
 for(const channel of ['widget','whatsapp','instagram']){
  if(await result(db.rpc('billing_grace_eligible',{p_brand:brandId,p_channel:channel}))===true)return;
 }
 throw new Error('paid_subscription_required');
}
async function create({brandId,userId,netPaise,expectedTotalPaise,expectedTaxBps},deps=dependencies()){
 const price=quote(netPaise);
 if(expectedTotalPaise!==price.totalPaise||expectedTaxBps!==price.taxBps)
  throw new Error('recharge_quote_changed');
 return createRechargeOrder({brandId,userId,price},deps);
}
async function createCreditRecharge({brandId,userId,credits,expectedPriceVersion,expectedTotalPaise,expectedTaxBps},deps){
 if(!creditRechargeEnabled(brandId) || !require('../middleware/workspacePermission.middleware').isWorkspaceTeamMode()){
  throw new Error('wallet_recharge_unavailable');
 }
 const priced=quoteCreditRecharge(credits,configuredWalletRechargeTaxBps());
 if(expectedPriceVersion!==priced.priceVersion||expectedTotalPaise!==priced.totalMinor||expectedTaxBps!==priced.taxBps){
  throw new Error('recharge_quote_changed');
 }
 return createRechargeOrder({brandId,userId,price:{
  netPaise:priced.netMinor,taxPaise:priced.taxMinor,totalPaise:priced.totalMinor,taxBps:priced.taxBps,
  creditUnits:priced.credits*unitsPerCredit,creditPriceVersion:priced.priceVersion
 }},deps??dependencies());
}
async function createRechargeOrder({brandId,userId,price},{db,gateway}){
 const id=randomUUID();
 const credit=price.creditUnits!=null;
 let existing;
 if(credit||workspaceOwnerRechargeEnabled(brandId)){
  const reservation=await result(db.rpc(credit?'reserve_workspace_owner_credit_recharge':'reserve_workspace_owner_recharge',{
   p_brand:brandId,p_actor:userId,p_recharge:id,p_net:price.netPaise,p_tax:price.taxPaise,p_total:price.totalPaise,
   ...(credit?{p_credit_units:price.creditUnits,p_price_version:price.creditPriceVersion,p_tax_bps:price.taxBps}:{})
  }));
  if(!reservation)throw new Error('workspace_not_owned');
  if(reservation.outcome==='existing' && reservation.recharge)existing=reservation.recharge;
  else if(reservation.outcome==='paid_subscription_required')throw new Error('paid_subscription_required');
  else if(reservation.outcome!=='reserved')throw new Error('recharge_creation_requires_review');
 }else{
  const subscription=await ownerSubscription(db,brandId,userId);
  if(!subscription)throw new Error('workspace_not_owned');
  await ensureRechargeEligible(db,subscription,brandId);
  existing=await result(db.from('ai_wallet_recharges').select('*').eq('brand_id',brandId)
   .in('status',['intent','order_created']).maybeSingle());
  if(!existing)await result(db.from('ai_wallet_recharges').insert({id,brand_id:brandId,
   owner_user_id:userId,net_paise:price.netPaise,tax_paise:price.taxPaise,
   total_paise:price.totalPaise,currency:'INR',status:'intent'}));
 }
 if(existing){
  if(existing.owner_user_id!==userId||existing.net_paise!==price.netPaise||
     existing.tax_paise!==price.taxPaise||existing.total_paise!==price.totalPaise||
     (existing.credit_units??null)!==(price.creditUnits??null)||
     (existing.credit_price_version??null)!==(price.creditPriceVersion??null)||
     (credit&&existing.credit_tax_bps!==price.taxBps))
   throw new Error('pending_recharge_exists');
  if(existing.review_required||!existing.provider_order_id)throw new Error('recharge_creation_requires_review');
  if(credit)return resumeCreditRecharge({brandId,userId,rechargeId:existing.id},{db,gateway});
  return existing;
 }
 // A timeout may have created the provider order. Keep the intent for review;
 // never issue a second chargeable order for an ambiguous first attempt.
 const remote=await gateway.createOrder({id,amount_paise:price.totalPaise,currency:'INR'});
 if(!ORDER_ID.test(remote?.id||'')||remote.amount!==price.totalPaise||
    remote.currency!=='INR'||remote.receipt!==id)throw new Error('recharge_creation_requires_review');
 const saved=await result(db.from('ai_wallet_recharges').update({provider_order_id:remote.id,
  status:'order_created',updated_at:new Date().toISOString()}).eq('id',id).eq('status','intent').select('*').single());
 return saved;
}
async function resumeCreditRecharge(target,deps){
 const {brandId,userId,rechargeId}=target;
 if(!creditRechargeEnabled(brandId)||!require('../middleware/workspacePermission.middleware').isWorkspaceTeamMode())
  throw new Error('wallet_recharge_unavailable');
 const {db,gateway}=deps??dependencies();
 const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
 const assertOwner=()=>assertCurrentBillingOwner(db,target);
 const readRecharge=async()=>{
  const row=await result(db.from('ai_wallet_recharges').select('*').eq('brand_id',brandId)
   .eq('id',rechargeId).eq('owner_user_id',userId).maybeSingle());
  if(!row)throw new Error('recharge_not_found');
  if(row.status!=='order_created'||row.review_required||row.provider_payment_id||
     row.paid_at||row.refund_reversed_at||row.uncredited_refunded_at||
     !ORDER_ID.test(row.provider_order_id||'')||!Number.isSafeInteger(row.credit_units)||
     row.credit_units<=0||row.credit_units%unitsPerCredit!==0||!row.credit_price_version||
     row.currency!=='INR'||!Number.isSafeInteger(row.net_paise)||row.net_paise<=0||
     !Number.isSafeInteger(row.tax_paise)||row.tax_paise<0||!Number.isSafeInteger(row.total_paise)||
     row.net_paise+row.tax_paise!==row.total_paise)throw new Error('recharge_checkout_unavailable');
  return row;
 };
 const assertEligible=async()=>{
  const balance=await result(db.rpc('read_customer_credit_balance',{p_brand:brandId,p_actor:userId}));
  if(balance?.rechargeEligible!==true||balance.paymentReview!==false||
     balance.pendingRechargeId!==rechargeId||configuredWalletRechargeTaxBps()===null)
   throw new Error('recharge_checkout_unavailable');
 };
 await assertOwner();
 const row=await readRecharge();
 await assertEligible();

 // Read the order after the collection so a newly recorded attempt invalidates an older list.
 const orderId=row.provider_order_id;
 const payments=await gateway.paymentsForOrder(orderId);
 const order=await gateway.order(orderId);
 if(order?.entity!=='order'||order.id!==orderId||order.receipt!==row.id||order.amount!==row.total_paise||
    order.currency!==row.currency||order.amount_paid!==0||order.amount_due!==row.total_paise||
    order.attempts!==payments.length||order.status!==(payments.length?'attempted':'created')||
    new Set(payments.map(payment=>payment?.id)).size!==payments.length||
    payments.some(payment=>payment?.entity!=='payment'||!PAYMENT_ID.test(payment.id||'')||
     payment.order_id!==orderId||payment.amount!==row.total_paise||payment.currency!==row.currency||
     payment.status!=='failed'||payment.captured!==false||payment.amount_refunded!==0||payment.refund_status!==null))
  throw new Error('recharge_checkout_unavailable');

 const current=await readRecharge();
 const reviewedFields=['provider_order_id','credit_units','credit_price_version','credit_tax_bps','currency',
  'net_paise','tax_paise','total_paise'];
 if(reviewedFields.some(field=>current[field]!==row[field]))throw new Error('recharge_checkout_unavailable');
 await assertEligible();
 await assertOwner();
 return current;
}
async function refresh({brandId,userId,rechargeId,expectedPaymentId,platformOperatorUserId},deps=dependencies()){
 const row=await result(deps.db.from('ai_wallet_recharges').select('*').eq('id',rechargeId)
  .eq('brand_id',brandId).eq('owner_user_id',userId).maybeSingle());
 return reconcileRecharge(row,expectedPaymentId,deps,platformOperatorUserId);
}
async function refreshForWorkspaceOwner({brandId,userId,rechargeId},deps=dependencies()){
 const row=await result(deps.db.from('ai_wallet_recharges')
  .select('*,workspace:brands!ai_wallet_recharges_brand_id_fkey!inner(is_active,claim:client_workspace_owners!client_workspace_owners_brand_id_fkey!inner(owner_user_id))')
  .eq('id',rechargeId).eq('brand_id',brandId).eq('workspace.is_active',true)
  .eq('workspace.claim.owner_user_id',userId).maybeSingle());
 return reconcileRecharge(row,null,deps);
}
async function reconcileRecharge(row,expectedPaymentId,{db,gateway},platformOperatorUserId){
 if(expectedPaymentId!=null&&!PAYMENT_ID.test(expectedPaymentId))throw new Error('invalid_recharge_payment_id');
 if(!row)throw new Error('recharge_not_found');
 if(row.review_required && !canInspectRefund(row) && row.status!=='refunded')throw new Error('recharge_requires_review');
 if(row.refund_reversed_at || row.status==='refunded'){
  if(expectedPaymentId!=null&&expectedPaymentId!==row.provider_payment_id)throw new Error('recharge_payment_verification_pending');
  return row;
 }
 if(!['order_created','paid'].includes(row.status)||!row.provider_order_id)
  throw new Error('recharge_creation_requires_review');
 const holdForReview=reason=>requireReview(db,row,reason,platformOperatorUserId);
 const [remote,payments]=await Promise.all([gateway.order(row.provider_order_id),
  gateway.paymentsForOrder(row.provider_order_id)]);
 if(remote.id!==row.provider_order_id||remote.receipt!==row.id||
    remote.amount!==row.total_paise||remote.currency!==row.currency||
    !['created','attempted','paid'].includes(remote.status))
  await holdForReview('provider_order_mismatch');
 const attemptIds=new Set(payments.map(payment=>payment?.id));
 if(attemptIds.size!==payments.length||payments.some(payment=>!PAYMENT_ID.test(payment?.id||'')||
    payment.order_id!==row.provider_order_id||!PAYMENT_STATES.has(payment.status)))
  await holdForReview('provider_payment_attempt_mismatch');
 const captured=payments.filter(payment=>['captured','refunded'].includes(payment.status));
 if(captured.length>1)await holdForReview('duplicate_captured_payments');
 if(remote.attempts!==payments.length||payments.some(payment=>['created','authorized'].includes(payment.status)))
  throw new Error('recharge_payment_verification_pending');
 if(captured.length===0){
  if(row.review_required)throw new Error('recharge_requires_review');
  if(row.status==='paid'||remote.status==='paid')throw new Error('recharge_payment_verification_pending');
  return row;
 }
 if(remote.status!=='paid')throw new Error('recharge_payment_verification_pending');
 if(remote.amount_paid!==row.total_paise||remote.amount_due!==0)
  await holdForReview('provider_order_mismatch');
 const candidate=captured[0];
 if(expectedPaymentId!=null&&expectedPaymentId!==candidate.id)
  throw new Error('recharge_payment_verification_pending');
 if(candidate.amount!==row.total_paise||candidate.currency!==row.currency)
  await holdForReview('captured_payment_mismatch_or_refund');

 // The collection locates the capture. Independently fetch the payment,
 // since a stale order snapshot can remain paid after an adjustment.
 const payment=await gateway.payment(candidate.id);
 if(payment?.id!==candidate.id||payment.order_id!==row.provider_order_id||
    payment.amount!==row.total_paise||payment.currency!==row.currency)
  await holdForReview('captured_payment_mismatch_or_refund');
 if(row.status==='order_created' && payment.status==='refunded' && payment.refund_status==='full' &&
    payment.amount_refunded===payment.amount)
  return closeRefundedRecharge(row,payment,{db,gateway},platformOperatorUserId);
 if(candidate.status==='refunded'||candidate.amount_refunded!==0||payment.amount_refunded!==0||payment.refund_status!==null)
  await holdForReview('captured_payment_mismatch_or_refund');
 if(row.review_required)throw new Error('recharge_requires_review');
 if(payment.status!=='captured'||payment.captured!==true)
  throw new Error('recharge_payment_verification_pending');
 if(row.status==='paid'){
  if(row.provider_payment_id!==payment.id)await holdForReview('payment_identity_changed');
  return row;
 }
 await rechargeMutation(db,'post_verified_wallet_recharge',{p_recharge:row.id,p_brand:row.brand_id,
  p_order:remote.id,p_payment:payment.id,p_amount:payment.amount,p_currency:payment.currency},platformOperatorUserId);
 return result(db.from('ai_wallet_recharges').select('*').eq('id',row.id).single());
}
async function reconcileOpenRecharge(deps){
 if(!enabled())return null;
 deps??=dependencies();
 const brandId=process.env.WALLET_RECHARGE_TEST_BRAND;
 // The existing unique open-recharge constraint bounds this to one row.
 const row=await result(deps.db.from('ai_wallet_recharges').select('id,owner_user_id,status,review_required,review_reason')
  .eq('brand_id',brandId).eq('status','order_created').maybeSingle());
 const report={recovered:0,pending:0,errors:0};
 if(!row)return report;
 const readSubscription=()=>workspaceOwnerRechargeEnabled(brandId)
  ? result(deps.db.from('billing_subscriptions').select('id').eq('brand_id',brandId).maybeSingle())
  : ownerSubscription(deps.db,brandId,row.owner_user_id);
 if((row.review_required && !canInspectRefund(row))||!await readSubscription()){
  report.errors=1;
  return report;
 }
 try{
  const state=await refresh({brandId,userId:row.owner_user_id,rechargeId:row.id},deps);
  if(['paid','refunded'].includes(state.status))report.recovered=1;
  else report.pending=1;
 }catch(error){
  if(error.message==='recharge_payment_verification_pending')report.pending=1;
  else report.errors=1;
 }
 return report;
}
module.exports={enabled,enabledForBrand,creditRechargeEnabled,quote,dependencies,create,createCreditRecharge,
 resumeCreditRecharge,refresh,refreshForWorkspaceOwner,ownerSubscription,quoteSubscription,ensureRechargeEligible,reconcileOpenRecharge};
