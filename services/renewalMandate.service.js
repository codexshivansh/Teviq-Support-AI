const {randomUUID}=require('node:crypto');
const billing=require('./subscriptionBilling.service');
const {plans}=require('./billingCatalog.service');
const CONSENT='renewal-autopay-2026-11-21-v1';
const REACTIVATION_CONSENT='expired-paid-reactivation-autopay-v1';
function reactivationEnabled(){
 return process.env.NODE_ENV==='staging' && process.env.BILLING_TEST_EXPIRED_REACTIVATION_ENABLED==='true';
}
const ID=/^sub_[a-zA-Z0-9]+$/;

function publicState(intent){
 if(!intent)return null;
 return {id:intent.id,providerSubscriptionId:intent.provider_subscription_id||null,
  planId:intent.plan_version,amount:intent.reactivation_plan?.amount_paise??null,scheduledStartAt:intent.scheduled_start_at,
  authorizationDeadlineAt:intent.reactivation_checkout_expires_at||
   new Date(Date.parse(intent.scheduled_start_at)-72*3600000).toISOString(),
  immediateCharge:!!intent.reactivation_checkout_expires_at,
  status:intent.provider_status,authorized:!!intent.activated_at,closed:!!intent.closed_at,
  cancelRequested:!!intent.cancel_requested_at};
}
async function openIntent(db,subscriptionId){
 return billing.result(db.from('billing_mandate_replacements').select('*')
  .eq('subscription_id',subscriptionId).is('activated_at',null).is('closed_at',null).maybeSingle());
}
function closedMandateCanRenew(subscription){
 const completed=subscription.provider_status==='completed' && !subscription.cancel_requested_at && !subscription.cancelled_at;
 const cancelled=subscription.provider_status==='cancelled' && Boolean(subscription.cancelled_at);
 return (completed||cancelled) && !subscription.review_required && !subscription.renewal_charge_review_required && !subscription.subscription_refund_review_required;
}
function sameCancellation(subscription,intent){
 return (subscription.cancel_requested_at||null)===(intent.previous_cancel_requested_at||null) &&
  (subscription.cancelled_at||null)===(intent.previous_cancelled_at||null);
}
async function start({brandId,userId,consentVersion,targetPlanId},deps=billing.dependencies()){
 const reactivation=consentVersion===REACTIVATION_CONSENT;
 if(reactivation&&!reactivationEnabled())throw new Error('reactivation_unavailable');
 if(targetPlanId!==undefined&&!reactivation)throw new Error('renewal_plan_change_unavailable');
 if(!reactivation&&consentVersion!==CONSENT)throw new Error('renewal_consent_required');
 const {db,gateway}=deps;
 let s=await billing.result(db.from('billing_subscriptions').select('*')
  .eq('brand_id',brandId).eq('owner_user_id',userId).single());
 const existing=await openIntent(db,s.id);
 if(existing){
  if(existing.cancel_requested_at)throw new Error('renewal_cancellation_pending');
  if(targetPlanId!==undefined&&targetPlanId!==existing.plan_version)throw new Error('reactivation_plan_already_selected');
  if(reactivation!==Boolean(existing.reactivation_checkout_expires_at))throw new Error('renewal_checkout_pending');
  if(Date.now()>=Date.parse(publicState(existing).authorizationDeadlineAt))
   throw new Error('renewal_authorization_expired');
  if(!closedMandateCanRenew(s)||!sameCancellation(s,existing)||s.provider_subscription_id!==existing.old_provider_subscription_id||
   s.paid_until!==(reactivation?existing.previous_paid_until:existing.scheduled_start_at))
   throw new Error('renewal_not_ready');
  return existing;
 }
 const paidUntil=Date.parse(s.paid_until);
 const eligibleTrialConversion=!s.paid_until && Boolean(s.access_started_at) &&
  (Boolean(s.cancelled_at)||billing.trialAccessEnd(s)<=Date.now());
 const eligiblePeriod=reactivation
  ? eligibleTrialConversion || (Number.isFinite(paidUntil)&&paidUntil<=Date.now())
  : Number.isFinite(paidUntil)&&paidUntil>Date.now()+72*3600000;
 if(!closedMandateCanRenew(s)||!s.access_started_at||!eligiblePeriod)throw new Error('renewal_not_ready');
 // Reconcile final old-mandate invoices before fixing the new billing start.
 const oldStatus=s.provider_status;
 s=await billing.reconcile(s,deps,{requireSettledMandate:true});
 if(!closedMandateCanRenew(s)||s.provider_status!==oldStatus)throw new Error('renewal_not_ready');
 const remote=await gateway.get(s.provider_subscription_id);
 if(remote.id!==s.provider_subscription_id||remote.plan_id!==s.provider_plan_id||
  remote.quantity!==1||remote.status!==oldStatus||
  remote.start_at*1000!==Date.parse(s.provider_start_at||s.trial_ends_at))
  throw new Error('old_mandate_requires_review');
 const id=randomUUID();
 const args={
  p_id:s.id,p_replacement:id,p_consent:consentVersion,p_provider:s.provider_subscription_id,
  p_status:remote.status,p_paid_until:s.paid_until||null,p_cancel_requested_at:s.cancel_requested_at||null,p_cancelled_at:s.cancelled_at||null
 };
 if(reactivation && targetPlanId!==undefined && targetPlanId!==s.plan_version){
  const target=plans.find(plan=>plan.id===targetPlanId);
  if(!target)throw new Error('invalid_reactivation_plan');
  await billing.result(db.rpc('create_expired_reactivation_with_plan',{
   ...args,p_plan:{...target,provider_plan_id:await billing.verifiedProviderPlan(target,gateway)}
  }));
 }else{
  const createIntent=reactivation?'create_expired_subscription_reactivation':'create_verified_renewal_mandate_intent';
  await billing.result(db.rpc(createIntent,args));
 }
 let intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',id).single());
 // The database intent precedes the provider call. A timeout is recovered by
 // its unique note; this route never repeats a create for the same intent.
 const created=await (reactivation?gateway.createReactivation(intent):gateway.createRenewal(intent));
 if(!ID.test(created.id||'')||!(reactivation
  ? matchesReactivation(created,intent) && created.status==='created' && created.start_at===null
  : created.plan_id===intent.provider_plan_id && created.start_at*1000===Date.parse(intent.scheduled_start_at)))
  throw new Error('renewal_creation_requires_review');
 intent=await billing.result(db.from('billing_mandate_replacements')
  .update({provider_subscription_id:created.id,provider_status:created.status})
  .eq('id',id).is('provider_subscription_id',null).select().single());
 if(intent.cancel_requested_at)throw new Error('renewal_cancellation_pending');
 return intent;
}
function matchesReactivation(remote,intent){
 return remote.plan_id===intent.provider_plan_id && remote.quantity===1 &&
  remote.expire_by*1000===Date.parse(intent.reactivation_checkout_expires_at) &&
  remote.notes?.teviq_replacement_id===intent.id &&
  remote.notes?.teviq_subscription_id===intent.subscription_id;
}
async function refreshReactivation(s,intent,{db,gateway}){
 let remote=await gateway.get(intent.provider_subscription_id);
 if(remote.id!==intent.provider_subscription_id||!matchesReactivation(remote,intent))
  throw new Error('reactivation_mismatch');
 if(intent.cancel_requested_at && !['cancelled','expired','completed'].includes(remote.status)){
  await gateway.cancel(intent.provider_subscription_id);
  remote=await gateway.get(intent.provider_subscription_id);
  if(remote.id!==intent.provider_subscription_id||!matchesReactivation(remote,intent)||
    !['cancelled','expired','completed'].includes(remote.status))throw new Error('renewal_cancellation_pending');
 }
 const history=await gateway.invoices(intent.provider_subscription_id);
 if(!Array.isArray(history.items)||history.complete!==true)throw new Error('invoice_list_requires_review');
 const expectedPayment={...s,provider_subscription_id:remote.id,
  amount_paise:intent.reactivation_plan?.amount_paise??s.amount_paise,
  currency:intent.reactivation_plan?.currency??s.currency};
 const paidInvoices=history.items.filter(invoice=>billing.isRecurringPaidInvoice(invoice,expectedPayment.amount_paise));
 if(paidInvoices.length===0 && !history.items.some(invoice=>billing.renewalInvoiceUnresolved(invoice,expectedPayment.amount_paise)) &&
   ['cancelled','expired'].includes(remote.status)){
  return billing.result(db.from('billing_mandate_replacements').update({
   provider_status:remote.status,closed_at:new Date().toISOString(),
   ...(Number.isSafeInteger(remote.start_at)?{scheduled_start_at:new Date(remote.start_at*1000).toISOString()}:{})
  }).eq('id',intent.id).is('activated_at',null).is('closed_at',null).select().single());
 }
 if(paidInvoices.length===0 && ['created','authenticated','active','pending','halted'].includes(remote.status)){
  return billing.result(db.from('billing_mandate_replacements').update({provider_status:remote.status})
   .eq('id',intent.id).is('activated_at',null).is('closed_at',null).select().single());
 }
 const invoice=paidInvoices.length===1?paidInvoices[0]:null;
 const payment=invoice?.payment_id?await gateway.payment(invoice.payment_id):null;
 try {
  if(!invoice||intent.cancel_requested_at||remote.status!=='active'||
    !Number.isSafeInteger(remote.start_at)||remote.start_at<=0||
    !Number.isSafeInteger(invoice.paid_at)||invoice.paid_at<=0)
   throw new Error('reactivation_payment_requires_review');
  const providerStartAt=new Date(remote.start_at*1000).toISOString();
  const paymentTerms=intent.previous_paid_until===null
   ? {...expectedPayment,direct_paid_conversion_at:providerStartAt}:expectedPayment;
  const {p_id,...verified}=billing.verifyInvoice(paymentTerms,invoice,payment);
  await billing.result(db.rpc('apply_expired_subscription_reactivation',{
   ...verified,p_replacement:intent.id,p_provider:remote.id,
   p_provider_start:providerStartAt,
   p_provider_paid_at:new Date(invoice.paid_at*1000).toISOString(),
   p_record_usage:process.env.AI_WALLET_FOUNDATION_ENABLED==='true'
  }));
 } catch(error) {
  if(error.code==='P0001'||error.message==='invoice_requires_review'||error.message==='reactivation_payment_requires_review'){
   await billing.result(db.from('billing_subscriptions').update({renewal_charge_review_required:true})
    .eq('id',s.id).eq('provider_subscription_id',s.provider_subscription_id));
  }
  throw error;
 }
 return billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
}
async function refresh({brandId,userId},deps=billing.dependencies()){
 const {db,gateway}=deps;
 const s=await billing.result(db.from('billing_subscriptions').select('*')
  .eq('brand_id',brandId).eq('owner_user_id',userId).single());
 let intent=await openIntent(db,s.id);
 if(!intent)return null;
 if(s.cancel_requested_at&&!intent.cancel_requested_at&&!sameCancellation(s,intent)){
  await billing.result(db.rpc('request_subscription_cancellation',{p_brand:brandId,p_owner:userId}));
  intent=await openIntent(db,s.id);
  if(!intent)return null;
 }
 if(!intent.provider_subscription_id){
  const recovered=await gateway.recoverRenewal(intent.id);
  if(!recovered)throw new Error('renewal_creation_requires_review');
  if(!ID.test(recovered.id||'')||!(intent.reactivation_checkout_expires_at
   ? matchesReactivation(recovered,intent)
   : recovered.plan_id===intent.provider_plan_id && recovered.start_at*1000===Date.parse(intent.scheduled_start_at)))
   throw new Error('renewal_mismatch');
  intent=await billing.result(db.from('billing_mandate_replacements')
   .update({provider_subscription_id:recovered.id,provider_status:recovered.status})
   .eq('id',intent.id).is('provider_subscription_id',null).select().single());
 }
 if(intent.reactivation_checkout_expires_at)return refreshReactivation(s,intent,deps);
 let remote=await gateway.get(intent.provider_subscription_id);
 if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
  remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at))
  throw new Error('renewal_mismatch');
 if(intent.cancel_requested_at){
  if(!['cancelled','expired','completed'].includes(remote.status)){
   if(['active','pending','halted'].includes(remote.status))
    await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
   await gateway.cancel(intent.provider_subscription_id);
   remote=await gateway.get(intent.provider_subscription_id);
  }
  if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
   remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at)||
   !['cancelled','expired','completed'].includes(remote.status))
   throw new Error('renewal_cancellation_pending');
  if(remote.status==='completed')
   await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
  return billing.result(db.from('billing_mandate_replacements')
   .update({provider_status:remote.status,closed_at:new Date().toISOString()})
   .eq('id',intent.id).select().single());
 }
 if(['active','pending','halted','completed'].includes(remote.status)){
  // A charge-capable replacement before the verified switch needs a visible
  // financial review, not only a failing webhook or background request.
  await billing.result(db.from('billing_subscriptions').update({review_required:true}).eq('id',s.id));
  await billing.result(db.from('billing_mandate_replacements').update({provider_status:remote.status}).eq('id',intent.id));
  throw new Error('renewal_payment_requires_review');
 }
 const patch={provider_status:remote.status};
 if(['cancelled','expired'].includes(remote.status))patch.closed_at=new Date().toISOString();
 intent=await billing.result(db.from('billing_mandate_replacements').update(patch).eq('id',intent.id).select().single());
 if(remote.status==='authenticated'){
  await billing.result(db.rpc('activate_renewal_mandate',{p_replacement:intent.id}));
  intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 }
 return intent;
}
module.exports={CONSENT,REACTIVATION_CONSENT,reactivationEnabled,matchesReactivation,publicState,openIntent,start,refresh};
