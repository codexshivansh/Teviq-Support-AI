const {randomUUID}=require('node:crypto');
const {createClient}=require('@supabase/supabase-js');
const {createSubscriptionGateway}=require('./subscriptionGateway.service');
const {plans}=require('./billingCatalog.service');
const {creditSubscriptionPlan,creditSubscriptionTargeted,creditProviderPlanMapping,creditTrialOffer,creditOfferEnabled,
 creditTestProviderPlanName,unitsPerCredit}=require('./creditBillingCatalog.service');
const CONSENT='trial-autopay-2026-11-21-full-72h';
const FULL_TRIAL_MS=72*60*60*1000;
const AUTHORIZATION_WINDOW_MS=6*60*60*1000;
function newTrialWindow(now=Date.now()){
 const start=Math.floor(now/1000)*1000;
 return {trial_started_at:new Date(start).toISOString(),trial_ends_at:new Date(start+FULL_TRIAL_MS+AUTHORIZATION_WINDOW_MS).toISOString()};
}
function enabled(){return process.env.BILLING_TEST_ENABLED==='true' && process.env.NODE_ENV!=='production' && process.env.AI_TRIAL_METERING_ENABLED==='true';}
function dependencies(){if(!enabled())throw new Error('billing_unavailable');return {db:createClient(process.env.SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY),gateway:createSubscriptionGateway({keyId:process.env.RAZORPAY_KEY_ID,keySecret:process.env.RAZORPAY_KEY_SECRET})};}
async function result(query){const {data,error}=await query;if(error)throw error;return data;}
async function flagPaymentReview(db,s){
 await result(db.from('billing_subscriptions').update({review_required:true})
  .eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id));
}
function requireSameMandate(snapshot,current){
 if(!current || current.provider_subscription_id!==snapshot.provider_subscription_id)
  throw new Error('subscription_mandate_changed');
}
const observationColumns=['provider_status','last_checked_at','access_started_at','paid_until','cancelled_at'];
function requireSameObservation(snapshot,current){
 requireSameMandate(snapshot,current);
 if(observationColumns.some(column=>(snapshot[column]??null)!==(current[column]??null)))
  throw new Error('subscription_observation_superseded');
}
function matchObservation(query,snapshot){
 for(const column of observationColumns){
  const value=snapshot[column];
  query=value==null?query.is(column,null):query.eq(column,value);
 }
 return query;
}
function trialAccessEnd(s){
 return Math.min(new Date(s.trial_ends_at).getTime(),new Date(s.access_started_at).getTime()+FULL_TRIAL_MS);
}
function publicState(s){
 const trialAccessEndsAt=s.access_started_at
  ? new Date(trialAccessEnd(s)).toISOString()
  : null;
 return {id:s.id,planId:s.plan_version,providerSubscriptionId:s.provider_subscription_id,
  ...(s.credit_trial_units==null?{}:{trialCredits:s.credit_trial_units/unitsPerCredit}),
  amount:s.amount_paise,currency:s.currency,accessStartedAt:s.access_started_at||null,
  trialEndsAt:s.trial_ends_at,trialAccessEndsAt,firstChargeAt:s.trial_ends_at,
  authorizationDeadlineAt:new Date(Date.parse(s.trial_ends_at)-FULL_TRIAL_MS).toISOString(),
  status:s.provider_status,cancelRequested:!!s.cancel_requested_at,cancelled:!!s.cancelled_at,
  retryRequired:!!s.retry_required,paidUntil:s.paid_until,features:s.features,
  reviewRequired:s.review_required,renewalChargeReviewRequired:!!s.renewal_charge_review_required,
  subscriptionRefundReviewRequired:!!s.subscription_refund_review_required};
}
function isPartialSubscriptionRefund(status, amount, refunded) {
 return status === 'captured' && Number.isSafeInteger(amount) && Number.isSafeInteger(refunded) &&
  refunded > 0 && refunded < amount;
}
function verifyInvoice(s,invoice,payment,{allowPartialRefund=false}={}){
 if(!payment || invoice.subscription_id!==s.provider_subscription_id || invoice.status!=='paid' || invoice.payment_id!==payment.id || !invoice.order_id || invoice.order_id!==payment.order_id || payment.status!=='captured' || payment.amount!==s.amount_paise || payment.currency!==s.currency || invoice.amount!==s.amount_paise || invoice.currency!==s.currency || !Number.isSafeInteger(invoice.billing_start) || !Number.isSafeInteger(invoice.billing_end) || invoice.billing_end<=invoice.billing_start || invoice.billing_start*1000<Date.parse(s.direct_paid_conversion_at||s.trial_ends_at))throw new Error('invoice_requires_review');
 if (payment.amount_refunded !== 0 &&
  !(allowPartialRefund && isPartialSubscriptionRefund(payment.status,payment.amount,payment.amount_refunded))) {
  throw new Error('invoice_requires_review');
 }
 return {p_id:s.id,p_payment:payment.id,p_invoice:invoice.id,p_amount:payment.amount,p_currency:payment.currency,p_start:new Date(invoice.billing_start*1000).toISOString(),p_end:new Date(invoice.billing_end*1000).toISOString()};
}
async function reviewMatchedPartialRefund(db, subscription, invoice, payment) {
 if (!isPartialSubscriptionRefund(payment?.status,payment?.amount,payment?.amount_refunded) ||
  payment.invoice_id !== invoice.id || invoice.amount_paid !== payment.amount) return false;
 const verified = verifyInvoice(subscription, invoice, payment, {allowPartialRefund:true});
 const row = await result(db.from('billing_subscription_payments')
  .select('invoice_id,amount_paise,period_start,period_end')
  .eq('subscription_id',subscription.id).eq('provider_subscription_id',subscription.provider_subscription_id)
  .eq('payment_id',payment.id).maybeSingle());
 if (!row || row.invoice_id !== verified.p_invoice || row.amount_paise !== verified.p_amount ||
  Date.parse(row.period_start) !== Date.parse(verified.p_start) ||
  Date.parse(row.period_end) !== Date.parse(verified.p_end)) return false;
 await result(db.from('billing_subscriptions').update({subscription_refund_review_required:true})
  .eq('id',subscription.id).eq('provider_subscription_id',subscription.provider_subscription_id));
 return true;
}
function paidInvoiceNeedsReview(s, invoice, payment) {
 return payment?.amount_refunded!==0 ||
  (Boolean(s.cancel_requested_at) && Date.parse(s.cancel_requested_at)<Date.parse(s.trial_ends_at) && invoice.status==='paid');
}
function paidPlanInvoiceMissingPeriod(s, invoice) {
 return isRecurringPaidInvoice(invoice,s.amount_paise) &&
  (!Number.isSafeInteger(invoice.billing_start) || !Number.isSafeInteger(invoice.billing_end));
}
function verifiedCreditFailureInvoice(subscription,invoices){
 const boundary=Date.parse(subscription.paid_until??subscription.trial_ends_at);
 const periodInvoices=invoices.filter(invoice=>Number.isSafeInteger(invoice.billing_start)&&invoice.billing_start*1000===boundary);
 if(periodInvoices.length!==1)return null;
 const [invoice]=periodInvoices;
 return /^inv_[A-Za-z0-9]+$/.test(invoice.id||'')&&invoice.subscription_id===subscription.provider_subscription_id&&
  invoice.status==='issued'&&invoice.amount===subscription.amount_paise&&invoice.currency===subscription.currency&&
  invoice.amount_paid===0&&invoice.amount_due===subscription.amount_paise&&invoice.paid_at==null&&
  Number.isSafeInteger(invoice.billing_end)&&invoice.billing_end>invoice.billing_start ? invoice.id : null;
}
function verifiedInvoiceUrl(row, invoice, providerSubscriptionId, currency) {
 if(!invoice || row.provider_subscription_id!==providerSubscriptionId || invoice.id!==row.invoice_id || invoice.subscription_id!==providerSubscriptionId || invoice.payment_id!==row.payment_id || invoice.status!=='paid' || invoice.amount!==row.amount_paise || invoice.amount_paid!==row.amount_paise || invoice.currency!==currency)return null;
 if (!Number.isSafeInteger(invoice.billing_start) || !Number.isSafeInteger(invoice.billing_end) ||
     invoice.billing_end <= invoice.billing_start ||
     invoice.billing_start * 1000 !== Date.parse(row.period_start) ||
     invoice.billing_end * 1000 !== Date.parse(row.period_end)) return null;
 try {
  const url=new URL(invoice.short_url);
  return url.origin==='https://rzp.io' && /^\/(?:i|rzp)\/[A-Za-z0-9]+$/.test(url.pathname) &&
    !url.username && !url.password && !url.search && !url.hash ? url.href : null;
 }catch{return null;}
}
const terminalMandateStatuses = new Set(['cancelled', 'completed', 'expired']);
async function readMandate(gateway, subscription) {
 const remote = await gateway.get(subscription.provider_subscription_id);
 if (remote?.id !== subscription.provider_subscription_id ||
     remote.plan_id !== subscription.provider_plan_id || remote.quantity !== 1 ||
     remote.start_at * 1000 !== Date.parse(subscription.provider_start_at || subscription.trial_ends_at)) {
  throw new Error('subscription_mismatch');
 }
 return remote;
}
function renewalRecoveryEligible(s, now=Date.now()) {
 const paidUntil=Date.parse(s?.paid_until);
 return Number.isFinite(paidUntil) && paidUntil<=now && ['pending','halted'].includes(s.provider_status) &&
  !s.cancel_requested_at && !s.cancelled_at && !s.review_required && !s.renewal_charge_review_required &&
  !s.subscription_refund_review_required && Boolean(s.provider_subscription_id);
}
async function renewalRecoveryLink({brandId,userId},{db,gateway}) {
 const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
 const {readOwnerSubscription}=require('./subscriptionOwnerRead.service');
 const teamMode=isWorkspaceTeamMode();
 const readCurrent=()=>result(readOwnerSubscription(db,{brandId,userId},'*'));
 const mandateBelongsToOwner=async subscription=>{
  if(!teamMode)return true;
  const replacement=await result(db.from('billing_mandate_replacements')
   .select('consenting_user_id,downgrade_owner_user_id').eq('subscription_id',subscription.id)
   .eq('provider_subscription_id',subscription.provider_subscription_id).not('activated_at','is',null).maybeSingle());
  return (replacement?.consenting_user_id||replacement?.downgrade_owner_user_id||subscription.owner_user_id)===userId;
 };
 const snapshot=await readCurrent();
 if(!renewalRecoveryEligible(snapshot)||!await mandateBelongsToOwner(snapshot))return null;
 const remote=await readMandate(gateway,snapshot);
 if(!['pending','halted'].includes(remote.status))return null;
 const current=await readCurrent();
 if(!renewalRecoveryEligible(current)||current.id!==snapshot.id||current.provider_subscription_id!==snapshot.provider_subscription_id||
  current.provider_plan_id!==snapshot.provider_plan_id||current.paid_until!==snapshot.paid_until||
  (current.provider_start_at||current.trial_ends_at)!==(snapshot.provider_start_at||snapshot.trial_ends_at)||
  !await mandateBelongsToOwner(current))return null;
 return verifiedRenewalRecoveryUrl(remote);
}
function verifiedRenewalRecoveryUrl(remote){
 if(typeof remote.short_url!=='string')return null;
 let url;
 try { url=new URL(remote.short_url); } catch { return null; }
 if(url.origin!=='https://rzp.io'||!/^\/rzp\/[A-Za-z0-9]+$/.test(url.pathname)||
  url.username||url.password||url.search||url.hash)return null;
 return url.href;
}
async function reconcile(s,{db,gateway},{requireSettledMandate=false}={}){
 if(!s.provider_subscription_id){
  const recovered=await gateway.recover(s.id,s.attempt_no||1);
  if(!recovered)throw new Error('subscription_creation_requires_review');
  if(recovered.plan_id!==s.provider_plan_id || recovered.start_at*1000!==Date.parse(s.provider_start_at||s.trial_ends_at))throw new Error('subscription_mismatch');
  if(s.plan_version===creditSubscriptionPlan.id)assertCreditMandateTerms(s,recovered);
  const attached=await result(db.from('billing_subscriptions').update({provider_subscription_id:recovered.id})
   .eq('id',s.id).eq('attempt_no',s.attempt_no||1).is('provider_subscription_id',null).select().maybeSingle());
  if(!attached)throw new Error('subscription_mandate_changed');
  s=attached;
 }
 let observedAt=new Date();
 let remote=await readMandate(gateway,s);
 // Fetch a fresh cancellation intent: webhook work must not overwrite a concurrent request.
 let fresh=await result(db.from('billing_subscriptions').select('*').eq('id',s.id).single());
 requireSameObservation(s,fresh);
 if(terminalMandateStatuses.has(fresh.provider_status) && !terminalMandateStatuses.has(remote.status))
  throw new Error('subscription_terminal_status_conflict');
 // A late mandate must never shorten the promised usable trial. Request
 // cancellation before any trial grant, even when the provider reports auth.
 const late=!fresh.access_started_at && !fresh.paid_until && !fresh.cancel_requested_at &&
  Date.now()>Date.parse(fresh.trial_ends_at)-FULL_TRIAL_MS;
 if(late && ['created','authenticated','pending'].includes(remote.status)){
  const updated=await result(matchObservation(db.from('billing_subscriptions')
   .update({cancel_requested_at:new Date().toISOString(),retry_required:true})
   .eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id),fresh)
   .is('cancel_requested_at',null).select().maybeSingle());
  const current=updated||await result(db.from('billing_subscriptions').select('*').eq('id',s.id).single());
  requireSameObservation(fresh,current);
  fresh=current;
 }
 if(fresh.cancel_requested_at && !terminalMandateStatuses.has(remote.status)){
  await gateway.cancel(s.provider_subscription_id);
  observedAt=new Date();
  remote=await readMandate(gateway,s);
 }
 if(fresh.cancel_requested_at && !terminalMandateStatuses.has(remote.status))throw new Error('cancellation_pending');
 const patch={provider_status:remote.status,last_checked_at:new Date().toISOString()};
 if(!fresh.access_started_at && !fresh.paid_until && ['expired','completed'].includes(remote.status))patch.retry_required=true;
 // A closed, unactivated checkout can free the verified business to try
 // again. Keep it held until a complete invoice read rules out a charge.
 const cancellationConfirmed=remote.status==='cancelled' ||
  (fresh.cancel_requested_at && terminalMandateStatuses.has(remote.status));
 const closureNeedsInvoiceCheck=cancellationConfirmed && !fresh.cancelled_at &&
  !fresh.access_started_at && !fresh.paid_until;
 if(cancellationConfirmed && !closureNeedsInvoiceCheck)
  patch.cancelled_at=fresh.cancelled_at||new Date().toISOString();
 const patched=await result(matchObservation(db.from('billing_subscriptions').update(patch)
  .eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id),fresh).select('*').maybeSingle());
 if(!patched)throw new Error('subscription_observation_superseded');
 // Creating a subscription is only an intent. Do not grant AI usage until the
 // provider confirms the customer's autopay authorization.
 if(remote.status==='authenticated' && !fresh.cancel_requested_at && !fresh.cancelled_at && !fresh.paid_until && !fresh.retry_required && Date.now()+FULL_TRIAL_MS<=Date.parse(fresh.trial_ends_at)){
  await result(db.rpc('start_subscription_trial_for_mandate',{p_id:s.id,p_provider:s.provider_subscription_id}));
  fresh=await result(db.from('billing_subscriptions').select('*').eq('id',s.id).single());
 }
 if(process.env.AI_WALLET_FOUNDATION_ENABLED==='true' && fresh.access_started_at && !fresh.direct_paid_conversion_at){
  await result(db.rpc('record_subscription_usage_cycle',{p_subscription:s.id}));
 }
 const invoices=await gateway.invoices(s.provider_subscription_id).catch(async error=>{
  if(error.message==='invoice_list_requires_review')await flagPaymentReview(db,s);
  throw error;
 });
 if(!Array.isArray(invoices.items) || invoices.complete!==true){
  await flagPaymentReview(db,s);
  throw new Error('invoice_list_requires_review');
 }
 const orderedInvoices=[...invoices.items].sort((a,b)=>
  (Number.isSafeInteger(a.billing_start)?a.billing_start:Number.MAX_SAFE_INTEGER)-
  (Number.isSafeInteger(b.billing_start)?b.billing_start:Number.MAX_SAFE_INTEGER));
 for(const invoice of orderedInvoices){
  if(invoice.status!=='paid')continue;
  if(!fresh.access_started_at && !fresh.paid_until && isRecurringPaidInvoice(invoice,s.amount_paise)){
   await flagPaymentReview(db,s);
   throw new Error('trial_access_missing_requires_review');
  }
  // Mandate authorization is not a recurring paid period.
  if(!Number.isSafeInteger(invoice.billing_start) || !Number.isSafeInteger(invoice.billing_end)){
   if(paidPlanInvoiceMissingPeriod(s,invoice)){
    await flagPaymentReview(db,s);
    throw new Error('invoice_requires_review');
   }
   continue;
  }
  const payment=await gateway.payment(invoice.payment_id);
  if (payment?.amount_refunded > 0) {
   if (fresh.subscription_refund_review_required && payment.id===invoice.payment_id &&
    payment.invoice_id===invoice.id && invoice.subscription_id===s.provider_subscription_id) {
    const held=await result(db.from('billing_unposted_subscription_refunds').select('provider_refund_id')
     .eq('subscription_id',s.id).eq('provider_subscription_id',s.provider_subscription_id)
     .eq('invoice_id',invoice.id).eq('payment_id',payment.id).limit(1).maybeSingle());
    if (held) {
     if (closureNeedsInvoiceCheck || requireSettledMandate) throw new Error('subscription_payment_refund_pending_review');
     continue;
    }
   }
   let matched;
   try { matched=await reviewMatchedPartialRefund(db,fresh,invoice,payment); }
   catch (error) {
    if (error.message==='invoice_requires_review') await flagPaymentReview(db,s);
    throw error;
   }
   if (matched) continue;
  }
  if(paidInvoiceNeedsReview(fresh,invoice,payment)) {
    await flagPaymentReview(db,s);
    throw new Error('payment_requires_review');
  }
  let verified;
  try{verified=verifyInvoice(s,invoice,payment);}
  catch(error){await flagPaymentReview(db,s);throw error;}
  const paidAtMs = invoice.paid_at * 1000;
  const providerPaidAt = Number.isSafeInteger(invoice.paid_at) && paidAtMs > 0 && paidAtMs <= Date.now()
   ? new Date(paidAtMs).toISOString() : null;
  let paymentState;
  try {
   const applyPayment = process.env.AI_WALLET_FOUNDATION_ENABLED === 'true'
    ? 'apply_subscription_payment_with_usage_cycle' : 'apply_verified_subscription_payment';
   paymentState = await result(db.rpc(applyPayment,{
    ...verified,p_provider:s.provider_subscription_id,p_provider_paid_at:providerPaidAt
   }));
  } catch(error) {
   if(error.message==='subscription_payment_refund_pending_review'){
    if(closureNeedsInvoiceCheck || requireSettledMandate)throw error;
    continue;
   }
   await flagPaymentReview(db,s);
   throw error;
  }
  if(paymentState==='renewal_review_required')throw new Error('renewal_charge_after_cancellation_requires_review');
 }
 if(requireSettledMandate && invoices.items.some(invoice=>renewalInvoiceUnresolved(invoice,s.amount_paise))){
  throw new Error('old_mandate_has_unresolved_invoice');
 }
 if(closureNeedsInvoiceCheck){
  const closed=await result(db.from('billing_subscriptions')
   .update({cancelled_at:new Date().toISOString()})
   .eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id)
   .eq('last_checked_at',patched.last_checked_at)
   .eq('provider_status',remote.status).is('cancelled_at',null).select('*').maybeSingle());
  if(closed)return closed;
 }
 const current=await result(db.from('billing_subscriptions').select('*').eq('id',s.id).single());
 requireSameMandate(s,current);
 if((closureNeedsInvoiceCheck && !current.cancelled_at) ||
    (requireSettledMandate && current.last_checked_at!==patched.last_checked_at))
  throw new Error('subscription_observation_superseded');
 if(s.paid_until && observedAt.getTime()>=Date.parse(s.paid_until)){
  await result(db.rpc('record_billing_renewal_observation',{
   p_subscription:s.id,p_provider:s.provider_subscription_id,p_paid_until:s.paid_until,
   p_status:remote.status,p_observed_at:observedAt.toISOString()
  }));
 }
 if(current.plan_version===creditSubscriptionPlan.id&&creditOfferEnabled(process.env)&&
  current.last_checked_at===patched.last_checked_at&&current.provider_status===remote.status){
  const conversionDue=Date.parse(current.trial_ends_at)-Date.now();
  const trialReminder=remote.status==='authenticated'&&!current.paid_until&&current.access_started_at&&
   conversionDue>0&&conversionDue<=86400000;
  const failedInvoice=['pending','halted'].includes(remote.status)
   ? verifiedCreditFailureInvoice(current,orderedInvoices) : null;
  if(trialReminder||failedInvoice){
   try {
    await result(db.rpc('record_credit_subscription_notice',{
     p_subscription:current.id,p_provider:current.provider_subscription_id,p_checked_at:patched.last_checked_at,
     p_status:remote.status,p_failed_invoice:failedInvoice
    }));
   } catch { console.warn('[credit-subscription-notices] Could not record a verified billing notice'); }
  }
 }
 return current;
}
async function verifiedProviderPlan(plan,gateway,env=process.env){
 const config=JSON.parse(env.RAZORPAY_TEST_PLAN_IDS||'{}');
 const isCreditPlan=plan.id===creditSubscriptionPlan.id;
 const providerPlan=isCreditPlan?creditProviderPlanMapping(config):config[plan.id];
 if(!/^plan_[a-zA-Z0-9]+$/.test(providerPlan||''))throw new Error('plan_not_configured');
 const remotePlan=await gateway.plan(providerPlan);
 if(remotePlan?.period!=='monthly'||remotePlan.interval!==1||remotePlan.item?.amount!==plan.amount_paise||
   remotePlan.item?.currency!==plan.currency||(isCreditPlan&&(remotePlan.id!==providerPlan||
    remotePlan.entity!=='plan'||remotePlan.item?.name!==creditTestProviderPlanName)))throw new Error('plan_mismatch');
 return providerPlan;
}
async function trialEligibility(db,{brandId,userId},creditTrial=false){
 const status=await result(creditTrial
  ? db.rpc('customer_credit_trial_status',{p_brand:brandId,p_actor:userId})
  : db.rpc('verified_business_trial_status',{p_brand:brandId,p_owner:userId}));
 if(!['available','used','checkout_pending','verification_required','unavailable'].includes(status)) {
  throw new Error('trial_eligibility_unavailable');
 }
 return status;
}
async function requireTrialEligibility(db,owner,creditTrial=false){
 const status=await trialEligibility(db,owner,creditTrial);
 if(status==='available')return;
 const errors={
  used:'verified_business_trial_already_used',
  checkout_pending:'verified_business_trial_checkout_pending',
  verification_required:'verified_business_trial_required',
  unavailable:'trial_eligibility_unavailable'
 };
 throw new Error(errors[status]);
}

function assertCreditMandateTerms(intent,remote){
 const firstCharge=Date.parse(intent.trial_ends_at);
 if(!/^sub_[A-Za-z0-9]+$/.test(remote?.id||'')||remote.quantity!==1||
   remote.plan_id!==intent.provider_plan_id||remote.start_at*1000!==firstCharge||
   (remote.expire_by!=null&&remote.expire_by*1000!==firstCharge-FULL_TRIAL_MS)||
   remote.notes?.teviq_subscription_id!==intent.id||remote.notes?.teviq_attempt_no!==String(intent.attempt_no||1)){
  throw new Error('subscription_creation_requires_review');
 }
}

async function createCreditTrialMandate(intent,owner,{db,gateway}){
 const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
 await assertCurrentBillingOwner(db,owner);
 const remote=await gateway.create(intent);
 assertCreditMandateTerms(intent,remote);
 if(remote.status!=='created')throw new Error('subscription_creation_requires_review');
 const attached=await result(db.from('billing_subscriptions').update({
  provider_subscription_id:remote.id,provider_status:remote.status
 }).eq('id',intent.id).eq('attempt_no',intent.attempt_no).is('provider_subscription_id',null).select().maybeSingle());
 if(!attached||attached.cancel_requested_at)throw new Error('subscription_creation_requires_review');
 await assertCurrentBillingOwner(db,owner);
 return attached;
}

async function startCreditTrial({brandId,userId,planId,expectedTrialCredits},deps){
 const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
 const {db,gateway}=deps;
 const offer=creditTrialOffer(brandId);
 if(!offer||planId!==offer.version||!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||'')){
  throw new Error('credit_subscription_unavailable');
 }
 const owner={brandId,userId};
 await assertCurrentBillingOwner(db,owner);
 const existing=await result(db.from('billing_subscriptions').select('*').eq('brand_id',brandId).maybeSingle());
 if(existing&&(existing.plan_version!==planId||existing.owner_user_id!==userId))throw new Error('subscription_exists');
 if((existing&&!existing.credit_trial_units)||
    expectedTrialCredits!==(existing?existing.credit_trial_units/unitsPerCredit:offer.trialCredits)){
  throw new Error('credit_trial_terms_changed');
 }
 if(existing){
  if(!existing.access_started_at&&!existing.paid_until)await requireTrialEligibility(db,owner,true);
  await assertCurrentBillingOwner(db,owner);
  return existing;
 }
 await requireTrialEligibility(db,owner,true);
 const providerPlan=await verifiedProviderPlan(creditSubscriptionPlan,gateway);
 const intent=await result(db.rpc('reserve_customer_credit_subscription',{
  p_brand:brandId,p_actor:userId,p_subscription:randomUUID(),p_provider_plan:providerPlan,
  p_trial_units:offer.trialCredits*unitsPerCredit
 }));
 return createCreditTrialMandate(intent,owner,deps);
}

async function start({brandId,userId,planId,consentVersion,expectedTrialCredits},deps=dependencies()){
 const {db,gateway}=deps;
 if(brandId==='teviq' || consentVersion!==CONSENT)throw new Error('consent_required');
 if(planId===creditSubscriptionPlan.id)
  return startCreditTrial({brandId,userId,planId,expectedTrialCredits},deps);
 const plan=plans.find(p=>p.id===planId);if(!plan)throw new Error('invalid_plan');
 const existing=await result(db.from('billing_subscriptions').select('*').eq('brand_id',brandId).maybeSingle());
 if(existing){
  if(existing.owner_user_id!==userId || existing.plan_version!==planId)throw new Error('subscription_exists');
  if(!existing.access_started_at && !existing.paid_until)await requireTrialEligibility(db,{brandId,userId});
  return existing;
 }
 if(creditSubscriptionTargeted(brandId))throw new Error('credit_subscription_unavailable');
 const access=await result(db.from('ai_trial_limits').select('*').eq('brand_id',brandId).maybeSingle());
 if(access && (access.access_mode==='internal'||(access.access_mode==='paid'&&Date.parse(access.ends_at)>Date.now())))throw new Error('existing_access');
 await requireTrialEligibility(db,{brandId,userId});
 const providerPlan=await verifiedProviderPlan(plan,gateway);
 const {id:version,name,duration_days,...snapshot}=plan;
 let s=await result(db.from('billing_subscriptions').insert({...snapshot,id:randomUUID(),brand_id:brandId,owner_user_id:userId,plan_version:version,provider_plan_id:providerPlan,consent_version:CONSENT,...newTrialWindow()}).select().single());
 // Persist intent before remote call. Never automatically recreate after a timeout.
 const remote=await gateway.create(s);
 if(!/^sub_[a-zA-Z0-9]+$/.test(remote.id||'')||remote.plan_id!==providerPlan||remote.start_at*1000!==Date.parse(s.trial_ends_at))throw new Error('subscription_creation_requires_review');
 s=await result(db.from('billing_subscriptions').update({provider_subscription_id:remote.id,provider_status:remote.status}).eq('id',s.id).select().single());
 return s;
}
function isRecurringInvoice(invoice,planAmount) {
 return invoice.amount===planAmount || Number.isSafeInteger(invoice.billing_start) ||
  Number.isSafeInteger(invoice.billing_end);
}
function isRecurringPaidInvoice(invoice,planAmount) {
 return invoice.status==='paid' && isRecurringInvoice(invoice,planAmount);
}
function renewalInvoiceUnresolved(invoice,planAmount) {
 if(invoice.status==='paid')return false;
 if(invoice.status==='partially_paid'||invoice.amount_paid>0||!Number.isSafeInteger(invoice.amount))return true;
 return isRecurringInvoice(invoice,planAmount) && !['expired','cancelled','deleted'].includes(invoice.status);
}
async function restart({brandId,userId,consentVersion,planId,expectedTrialCredits},deps=dependencies()){
 if(consentVersion!==CONSENT)throw new Error('consent_required');
 const {db,gateway}=deps;
 const s=await result(db.from('billing_subscriptions').select('*').eq('brand_id',brandId).eq('owner_user_id',userId).single());
 const creditTrial=s.plan_version===creditSubscriptionPlan.id;
 if(creditTrial||planId===creditSubscriptionPlan.id){
  const {assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
  if(!creditTrial||!creditTrialOffer(brandId)||(planId!==undefined&&planId!==s.plan_version)||
     !/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||''))throw new Error('credit_subscription_unavailable');
  if(!s.credit_trial_units||expectedTrialCredits!==s.credit_trial_units/unitsPerCredit)throw new Error('credit_trial_terms_changed');
  await assertCurrentBillingOwner(db,{brandId,userId});
  if(await verifiedProviderPlan(creditSubscriptionPlan,gateway)!==s.provider_plan_id)throw new Error('plan_mismatch');
 }
 const cancelledBeforeTrial = s.provider_status === 'cancelled' && Boolean(s.cancelled_at);
 if((!s.retry_required && !cancelledBeforeTrial) || s.review_required || s.access_started_at || s.paid_until || !s.provider_subscription_id)throw new Error('retry_requires_review');
 await requireTrialEligibility(db,{brandId,userId},creditTrial);
 const remote=await gateway.get(s.provider_subscription_id);
 if(remote.id!==s.provider_subscription_id || remote.plan_id!==s.provider_plan_id || remote.start_at*1000!==Date.parse(s.trial_ends_at))throw new Error('subscription_mismatch');
 if(creditTrial)assertCreditMandateTerms(s,remote);
 if(!['cancelled','expired'].includes(remote.status))throw new Error('old_mandate_not_closed');
 const invoices=await gateway.invoices(s.provider_subscription_id);
 if(!Array.isArray(invoices.items)||invoices.complete!==true)throw new Error('invoice_list_requires_review');
 if(invoices.items.some(invoice=>isRecurringPaidInvoice(invoice,s.amount_paise))){
  await flagPaymentReview(db,s);throw new Error('payment_requires_review');
 }
 const changingPlan=planId !== undefined && planId !== s.plan_version;
 const plan=plans.find(item=>item.id===planId);
 if(changingPlan && !plan)throw new Error('invalid_plan');
 const args={p_id:s.id,p_provider:s.provider_subscription_id,p_consent:CONSENT};
 if(changingPlan)args.p_plan={...plan,provider_plan_id:await verifiedProviderPlan(plan,gateway)};
 await result(db.from('billing_subscriptions').update({provider_status:remote.status,retry_required:true}).eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id));
 await result(db.rpc(changingPlan?'restart_subscription_with_plan':'restart_subscription_setup',args));
 let next=await result(db.from('billing_subscriptions').select('*').eq('id',s.id).single());
 if(creditTrial)return createCreditTrialMandate(next,{brandId,userId},deps);
 // An ambiguous create timeout is recovered by reconciliation, never by
 // sending another create request for the same attempt.
 const created=await gateway.create(next);
 if(!/^sub_[a-zA-Z0-9]+$/.test(created.id||'')||created.plan_id!==next.provider_plan_id||created.start_at*1000!==Date.parse(next.trial_ends_at))throw new Error('subscription_creation_requires_review');
 next=await result(db.from('billing_subscriptions').update({provider_subscription_id:created.id,provider_status:created.status}).eq('id',s.id).is('provider_subscription_id',null).select().single());
 return next;
}
module.exports={CONSENT,FULL_TRIAL_MS,AUTHORIZATION_WINDOW_MS,newTrialWindow,trialAccessEnd,enabled,dependencies,result,publicState,verifyInvoice,isPartialSubscriptionRefund,paidInvoiceNeedsReview,paidPlanInvoiceMissingPeriod,verifiedInvoiceUrl,verifiedProviderPlan,isRecurringPaidInvoice,renewalInvoiceUnresolved,renewalRecoveryLink,verifiedRenewalRecoveryUrl,reconcile,start,restart,trialEligibility};
