const {randomUUID}=require('node:crypto');
const billing=require('./subscriptionBilling.service');
const {plans}=require('./billingCatalog.service');
const {creditOfferEnabled,creditSubscriptionPlan}=require('./creditBillingCatalog.service');
const CONSENT='renewal-autopay-2026-11-21-v1';
const REACTIVATION_CONSENT='expired-paid-reactivation-autopay-v1';
const DOWNGRADE_CONSENT='scheduled-downgrade-autopay-v1';
const ACTIVE_DOWNGRADE_CONSENT='active-downgrade-replace-autopay-v1';
function activeDowngradeEnabled(){
 return downgradeEnabled() && process.env.BILLING_TEST_ACTIVE_DOWNGRADE_ENABLED==='true';
}
function downgradeEnabled(){
 return process.env.NODE_ENV==='staging' && process.env.BILLING_TEST_SCHEDULED_DOWNGRADE_ENABLED==='true';
}
function reactivationEnabled(){
 return process.env.NODE_ENV==='staging' && process.env.BILLING_TEST_EXPIRED_REACTIVATION_ENABLED==='true';
}
const ID=/^sub_[a-zA-Z0-9]+$/;
const terminalMandateStatuses=new Set(['cancelled','expired','completed']);

function recordReplacementChargeReview({db,intent,expectedProvider,source,error,invoice}){
 const reportedInvoice=invoice?.subscription_id===intent.provider_subscription_id?invoice:null;
 const reason=error.message==='invoice_requires_review'?'invoice_requires_review'
  :error.code==='P0001'?'atomic_application_rejected':'payment_requires_review';
 return billing.result(db.rpc('record_billing_renewal_charge_review',{
  p_subscription:intent.subscription_id,p_expected_provider:expectedProvider,
  p_observed_provider:intent.provider_subscription_id,p_replacement:intent.id,
  p_source:source,p_reason:reason,
  p_invoice:typeof reportedInvoice?.id==='string'?reportedInvoice.id:null,
  p_payment:typeof reportedInvoice?.payment_id==='string'?reportedInvoice.payment_id:null
 }));
}

function publicState(intent){
 if(!intent)return null;
 return {id:intent.id,providerSubscriptionId:intent.provider_subscription_id||null,
  planId:intent.plan_version,amount:intent.downgrade_plan?.amount_paise??intent.reactivation_plan?.amount_paise??null,scheduledStartAt:intent.scheduled_start_at,
  authorizationDeadlineAt:intent.reactivation_checkout_expires_at||
   new Date(Date.parse(intent.scheduled_start_at)-72*3600000).toISOString(),
  immediateCharge:!!intent.reactivation_checkout_expires_at,
  scheduledDowngrade:!!intent.downgrade_plan,
  ...(intent.downgrade_handoff_started_at?{activeDowngrade:true,predecessorClosed:Boolean(intent.previous_cancelled_at)}:{}),
  ...(intent.downgrade_plan?{
   mandateAuthorized:intent.provider_status==='authenticated'||!!intent.activated_at,
   paymentFailed:Boolean(intent.downgrade_failed_invoice_id && ['pending','halted'].includes(intent.provider_status) && !intent.cancel_requested_at)
  }:{}),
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
async function start({brandId,userId,consentVersion,targetPlanId,expectedPaidUntil},deps=billing.dependencies()){
 const reactivation=consentVersion===REACTIVATION_CONSENT;
 if(reactivation&&!reactivationEnabled())throw new Error('reactivation_unavailable');
 const activeHandoff=consentVersion===ACTIVE_DOWNGRADE_CONSENT;
 const downgrade=consentVersion===DOWNGRADE_CONSENT||activeHandoff;
 if(activeHandoff&&!activeDowngradeEnabled())throw new Error('active_downgrade_unavailable');
 if(downgrade&&!downgradeEnabled())throw new Error('downgrade_unavailable');
 if(targetPlanId!==undefined&&!reactivation&&!downgrade)throw new Error('renewal_plan_change_unavailable');
 if(!reactivation&&!downgrade&&consentVersion!==CONSENT)throw new Error('renewal_consent_required');
 const {db,gateway}=deps;
 const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
 const {readOwnerSubscription,assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
 const workspaceOwnerFlow=isWorkspaceTeamMode();
 const owner={brandId,userId};
 let s=await billing.result(readOwnerSubscription(db,owner,'*'));
 await assertCurrentBillingOwner(db,owner);
 if(!s)throw new Error('renewal_not_ready');
 if(s.plan_version===creditSubscriptionPlan.id){
  if(downgrade||(targetPlanId!==undefined&&targetPlanId!==s.plan_version))
   throw new Error('renewal_plan_change_unavailable');
  if(!workspaceOwnerFlow||!creditOfferEnabled(process.env)||!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||''))
   throw new Error('renewal_not_ready');
  if(await billing.verifiedProviderPlan(creditSubscriptionPlan,gateway)!==s.provider_plan_id)
   throw new Error('plan_mismatch');
 }
 const consentedDowngradeBoundary=typeof expectedPaidUntil==='string'?Date.parse(expectedPaidUntil):NaN;
 if(downgrade&&consentedDowngradeBoundary!==Date.parse(s.paid_until))
  throw new Error('downgrade_billing_date_changed');
 const downgradeTarget=downgrade?plans.find(plan=>plan.id===targetPlanId&&plan.amount_paise<s.amount_paise&&plan.currency===s.currency):null;
 if(downgrade&&!downgradeTarget)throw new Error('invalid_downgrade_plan');
 const existing=await openIntent(db,s.id);
 if(existing){
  if(existing.cancel_requested_at)throw new Error('renewal_cancellation_pending');
  if(workspaceOwnerFlow
   ? (existing.consenting_user_id||existing.downgrade_owner_user_id||s.owner_user_id)!==userId
   : existing.downgrade_plan&&existing.downgrade_owner_user_id!==userId)throw new Error('renewal_not_ready');
  if(targetPlanId!==undefined&&targetPlanId!==existing.plan_version)throw new Error('reactivation_plan_already_selected');
  if(activeHandoff!==Boolean(existing.downgrade_handoff_started_at)||downgrade!==Boolean(existing.downgrade_plan)||reactivation!==Boolean(existing.reactivation_checkout_expires_at))throw new Error('renewal_checkout_pending');
  if(Date.now()>=Date.parse(publicState(existing).authorizationDeadlineAt))
   throw new Error('renewal_authorization_expired');
  if(activeHandoff&&!existing.downgrade_create_claimed_at){
   return advanceActiveDowngrade(s,existing,deps);
  }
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
 const predecessorEligible=subscription=>activeHandoff
  ? subscription.provider_status==='active'&&!subscription.cancel_requested_at&&!subscription.cancelled_at&&
    !subscription.review_required&&!subscription.renewal_charge_review_required&&!subscription.subscription_refund_review_required
  : closedMandateCanRenew(subscription);
 if(!predecessorEligible(s)||!s.access_started_at||!eligiblePeriod)throw new Error('renewal_not_ready');
 // Reconcile final old-mandate invoices before fixing the new billing start.
 const oldStatus=s.provider_status;
 s=await billing.reconcile(s,deps,{requireSettledMandate:true});
 if(downgrade&&consentedDowngradeBoundary!==Date.parse(s.paid_until))
  throw new Error('downgrade_billing_date_changed');
 if(!predecessorEligible(s)||s.provider_status!==oldStatus)
  throw new Error('renewal_not_ready');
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
 const changingReactivationPlan=reactivation&&targetPlanId!==undefined&&targetPlanId!==s.plan_version;
 const target=downgradeTarget||(changingReactivationPlan?plans.find(plan=>plan.id===targetPlanId):null);
 if(changingReactivationPlan&&!target)throw new Error('invalid_reactivation_plan');
 const plan=target?{...target,provider_plan_id:await billing.verifiedProviderPlan(target,gateway)}:null;
 if(workspaceOwnerFlow){
  try{
   await billing.result(db.rpc('create_workspace_owner_renewal_intent',{
    ...args,p_brand:brandId,p_actor:userId,p_plan:plan
   }));
  }catch(error){
   await assertCurrentBillingOwner(db,owner);
   throw error;
  }
 }else if(downgrade){
  await billing.result(db.rpc('create_scheduled_subscription_downgrade',{...args,p_owner:userId,p_plan:plan}));
 }else if(changingReactivationPlan){
  await billing.result(db.rpc('create_expired_reactivation_with_plan',{...args,p_plan:plan}));
 }else{
  const createIntent=reactivation?'create_expired_subscription_reactivation':'create_verified_renewal_mandate_intent';
  await billing.result(db.rpc(createIntent,args));
 }
 const intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',id).single());
 if(activeHandoff)return advanceActiveDowngrade(s,intent,deps);
 return createProviderRenewal(intent,deps);
}
async function createProviderRenewal(intent,{db,gateway}){
 const reactivation=Boolean(intent.reactivation_checkout_expires_at), downgrade=Boolean(intent.downgrade_plan);
 // The database intent precedes the provider call. A timeout is recovered by
 // its unique note; this route never repeats a create for the same intent.
 const created=await (reactivation?gateway.createReactivation(intent):gateway.createRenewal(intent));
 if(!ID.test(created.id||'')||!(reactivation
  ? matchesReactivation(created,intent) && created.status==='created' && created.start_at===null
  : downgrade ? matchesScheduledReplacement(created,intent) && created.status==='created'
 : created.plan_id===intent.provider_plan_id && created.start_at*1000===Date.parse(intent.scheduled_start_at)))
  throw new Error('renewal_creation_requires_review');
 const attached=await billing.result(db.from('billing_mandate_replacements')
  .update({provider_subscription_id:created.id,provider_status:created.status})
  .eq('id',intent.id).is('provider_subscription_id',null).select().single());
 if(attached.cancel_requested_at)throw new Error('renewal_cancellation_pending');
 return attached;
}

async function advanceActiveDowngrade(subscription,intent,deps){
 const {db}=deps;
 if(subscription.owner_user_id!==intent.downgrade_owner_user_id||
    subscription.provider_subscription_id!==intent.old_provider_subscription_id||
    subscription.paid_until!==intent.scheduled_start_at)
  throw new Error('active_downgrade_not_ready');

 // The original read can predate the cancellation fence. Reconciliation
 // re-reads local state and verifies the old mandate and its invoices.
 const closed=await billing.reconcile(subscription,deps,{requireSettledMandate:true});
 const claim=await billing.result(db.rpc('claim_active_downgrade_creation',{
  p_replacement:intent.id,p_owner:subscription.owner_user_id,p_checked_at:closed.last_checked_at||null
 }));
 const current=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 if(claim==='claimed')return createProviderRenewal(current,deps);
 // Another caller claimed a create. Never send another create POST for it.
 return current;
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
 const unresolvedInvoices=history.items.filter(invoice=>billing.renewalInvoiceUnresolved(invoice,expectedPayment.amount_paise));
 const terminalWithoutActivation=['cancelled','expired'].includes(remote.status);
 // Razorpay can close an unused mandate before closing its issued invoice.
 // Keep the replacement open for retry without classifying it as a charge.
 if(intent.cancel_requested_at && terminalWithoutActivation && unresolvedInvoices.length>0 &&
   history.items.every(invoice=>['issued','cancelled','expired','deleted'].includes(invoice.status) &&
    invoice.amount_paid===0 && invoice.payment_id==null &&
    Number.isSafeInteger(invoice.amount) && invoice.amount>0)){
  throw new Error('reactivation_invoice_closure_pending');
 }
 if(paidInvoices.length===0 && unresolvedInvoices.length===0 && terminalWithoutActivation){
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
   const reported=invoice||(paidInvoices.length===0&&unresolvedInvoices.length===1?unresolvedInvoices[0]:null);
   await recordReplacementChargeReview({db,intent,expectedProvider:s.provider_subscription_id,
    source:'subscription_reactivation',error,invoice:reported});
  }
  throw error;
 }
 return billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
}
function matchesScheduledReplacement(remote,intent){
 const anchor=Date.parse(intent.scheduled_start_at);
 return remote.plan_id===intent.provider_plan_id && remote.quantity===1 &&
  remote.start_at*1000===anchor && remote.expire_by*1000===anchor-72*3600000 &&
  remote.notes?.teviq_replacement_id===intent.id &&
  remote.notes?.teviq_subscription_id===intent.subscription_id;
}
function failedDowngradeInvoice(intent,history){
 const target=intent.downgrade_plan;
 const recurring=history.filter(invoice=>invoice.amount===target.amount_paise||
  Number.isSafeInteger(invoice.billing_start)||Number.isSafeInteger(invoice.billing_end));
 if(recurring.length!==1)return null;

 const [invoice]=recurring;
 return /^inv_[A-Za-z0-9]+$/.test(invoice.id||'') &&
  invoice.subscription_id===intent.provider_subscription_id && invoice.status==='issued' &&
  invoice.amount===target.amount_paise && invoice.currency===target.currency &&
  invoice.amount_paid===0 && invoice.amount_due===target.amount_paise && invoice.paid_at==null &&
  Number.isSafeInteger(invoice.billing_start) && Number.isSafeInteger(invoice.billing_end) &&
  invoice.billing_start*1000===Date.parse(intent.scheduled_start_at) && invoice.billing_end>invoice.billing_start
  ? invoice.id : null;
}

function hasDowngradeRecoveryEvidence(s,intent,userId){
 const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
 return Boolean(s && intent?.downgrade_plan && intent.downgrade_failed_invoice_id &&
  (isWorkspaceTeamMode()?intent.consenting_user_id||intent.downgrade_owner_user_id:intent.downgrade_owner_user_id)===userId && intent.provider_subscription_id &&
  ['pending','halted'].includes(intent.provider_status) && closedMandateCanRenew(s) &&
  sameCancellation(s,intent) && !intent.cancel_requested_at &&
  s.provider_subscription_id===intent.old_provider_subscription_id &&
  s.access_started_at && s.plan_version===intent.previous_plan_version &&
  s.provider_plan_id===intent.previous_provider_plan_id && s.amount_paise===intent.previous_amount_paise &&
  s.provider_start_at===intent.previous_provider_start_at &&
  s.paid_until===intent.scheduled_start_at && Date.parse(s.paid_until)<=Date.now() &&
  Date.parse(intent.downgrade_observed_at)>=Date.parse(intent.scheduled_start_at));
}

async function downgradeRecoveryLink({brandId,userId},deps=billing.dependencies()){
 const {db,gateway}=deps;
 const {readOwnerSubscription}=require('./subscriptionOwnerRead.service');
 const readSubscription=()=>billing.result(readOwnerSubscription(db,{brandId,userId},'*'));
 const subscription=await readSubscription();
 if(!subscription)return null;
 const intent=await openIntent(db,subscription.id);
 if(!hasDowngradeRecoveryEvidence(subscription,intent,userId))return null;

 const remote=await gateway.get(intent.provider_subscription_id);
 if(remote.id!==intent.provider_subscription_id||!matchesScheduledReplacement(remote,intent)||
    remote.paid_count!==0||!['pending','halted'].includes(remote.status))return null;
 const url=billing.verifiedRenewalRecoveryUrl(remote);
 if(!url)return null;
 const invoices=await gateway.invoices(intent.provider_subscription_id);
 if(invoices.complete!==true||!Array.isArray(invoices.items)||
    failedDowngradeInvoice(intent,invoices.items)!==intent.downgrade_failed_invoice_id)return null;

 const [current,currentIntent]=await Promise.all([readSubscription(),openIntent(db,subscription.id)]);
 if(!hasDowngradeRecoveryEvidence(current,currentIntent,userId)||currentIntent.id!==intent.id||
    currentIntent.provider_subscription_id!==intent.provider_subscription_id||
    currentIntent.downgrade_failed_invoice_id!==intent.downgrade_failed_invoice_id)return null;
 return url;
}

async function refreshScheduledDowngrade(subscription,intent,remote,observedAt,{db,gateway}){
 const mandate=intent.provider_subscription_id;
 const readIntent=()=>billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 const save=async({failedInvoice=null,close=false}={})=>{
  const applied=await billing.result(db.rpc('observe_downgrade_provider_state',{
   p_replacement:intent.id,p_provider:mandate,p_status:remote.status,p_observed_at:observedAt,
   p_failed_invoice:failedInvoice,p_close:close
  }));
  return {applied,intent:await readIntent()};
 };

 const terminal=['cancelled','expired','completed'];
 if(intent.cancel_requested_at&&!terminal.includes(remote.status)){
  await gateway.cancel(mandate);
  observedAt=new Date().toISOString();
  remote=await gateway.get(mandate);
  if(remote.id!==mandate||!matchesScheduledReplacement(remote,intent)||!terminal.includes(remote.status))
   throw new Error('renewal_cancellation_pending');
 }
 if(['created','authenticated'].includes(remote.status))return (await save()).intent;

 const couldBeFailed=['pending','halted'].includes(remote.status);
 // End eligibility as soon as a newer matched observation leaves failed status.
 // A later invoice API failure must not keep the old grace proof effective.
 if(!couldBeFailed){
  const observation=await save();
  if(!observation.applied)return observation.intent;
 }
 const history=await gateway.invoices(mandate);
 if(!Array.isArray(history.items)||history.complete!==true)throw new Error('invoice_list_requires_review');

 const paymentTerms={...subscription,provider_subscription_id:mandate,
  amount_paise:intent.downgrade_plan.amount_paise,currency:intent.downgrade_plan.currency};
 const paidInvoices=history.items.filter(invoice=>billing.isRecurringPaidInvoice(invoice,paymentTerms.amount_paise));
 if(couldBeFailed){
  const failedInvoice=remote.paid_count===0&&paidInvoices.length===0&&!intent.cancel_requested_at&&
    Date.parse(observedAt)>=Date.parse(intent.scheduled_start_at)
   ? failedDowngradeInvoice(intent,history.items):null;
  const observation=await save({failedInvoice});
  if(!observation.applied||paidInvoices.length===0)return observation.intent;
 }
 const unresolvedInvoices=history.items.filter(invoice=>billing.renewalInvoiceUnresolved(invoice,paymentTerms.amount_paise));
 // Activation and the first recurring invoice can become visible separately.
 // Wait for a consistent read without placing a review hold on the old plan.
 const expectedUnpaidInvoice=unresolvedInvoices.length===1&&unresolvedInvoices[0].payment_id==null&&
  failedDowngradeInvoice(intent,unresolvedInvoices)===unresolvedInvoices[0].id;
 if(remote.status==='active'&&!intent.cancel_requested_at&&[0,1].includes(remote.paid_count)&&
    paidInvoices.length===0&&(unresolvedInvoices.length===0||expectedUnpaidInvoice)){
  throw new Error('renewal_payment_evidence_pending');
 }
 if(paidInvoices.length===0&&['cancelled','expired'].includes(remote.status)&&unresolvedInvoices.length===0){
  if(remote.paid_count===0)return (await save({close:true})).intent;
  if(remote.paid_count===1)throw new Error('renewal_payment_evidence_pending');
 }

 const invoice=paidInvoices.length===1?paidInvoices[0]:null;
 try{
  if(!invoice||intent.cancel_requested_at||remote.status!=='active'||
     !Number.isSafeInteger(invoice.paid_at)||invoice.paid_at<=0||invoice.amount_paid!==paymentTerms.amount_paise)
   throw new Error('scheduled_downgrade_payment_requires_review');
  const payment=invoice.payment_id?await gateway.payment(invoice.payment_id):null;
  if(payment?.invoice_id!==invoice.id)
   throw new Error('scheduled_downgrade_payment_requires_review');
  const {p_id,...verified}=billing.verifyInvoice(paymentTerms,invoice,payment);
  const paidAt=invoice.paid_at*1000;
  if(Date.parse(verified.p_start)!==Date.parse(intent.scheduled_start_at)||
     paidAt<Date.parse(verified.p_start)||paidAt>=Date.parse(verified.p_end)||
     paidAt>Date.now()||![0,1].includes(remote.paid_count)){
   throw new Error('scheduled_downgrade_payment_requires_review');
  }
  if(unresolvedInvoices.length>0&&!expectedUnpaidInvoice)throw new Error('scheduled_downgrade_payment_requires_review');
  if(remote.paid_count===0||expectedUnpaidInvoice)throw new Error('renewal_payment_evidence_pending');
  await billing.result(db.rpc('apply_observed_scheduled_subscription_downgrade',{
   ...verified,p_replacement:intent.id,p_provider:mandate,
   p_provider_paid_at:new Date(paidAt).toISOString(),
   p_record_usage:process.env.AI_WALLET_FOUNDATION_ENABLED==='true',
   p_expected_observed_at:observedAt
  }));
 }catch(error){
  if(error.code==='P0001'||['invoice_requires_review','scheduled_downgrade_payment_requires_review'].includes(error.message)){
   const reported=unresolvedInvoices.length===1&&(!invoice||!expectedUnpaidInvoice)?unresolvedInvoices[0]:invoice;
   await recordReplacementChargeReview({db,intent,expectedProvider:intent.old_provider_subscription_id,
    source:'scheduled_downgrade',error,invoice:reported});
  }
  throw error;
 }
 return readIntent();
}
async function applyFirstSamePlanRenewal(subscription,intent,remote,{db,gateway}){
 const anchor=Date.parse(intent.scheduled_start_at);
 if(intent.consent_version!==CONSENT||!matchesScheduledReplacement(remote,intent)||
    remote.paid_count!==1||anchor>Date.now())throw new Error('renewal_payment_requires_review');

 const history=await gateway.invoices(remote.id);
 if(!Array.isArray(history.items)||history.complete!==true)throw new Error('invoice_list_requires_review');
 const paid=history.items.filter(invoice=>billing.isRecurringPaidInvoice(invoice,subscription.amount_paise));
 if(paid.length===0)throw new Error('renewal_payment_evidence_pending');
 const [invoice]=paid;
 if(paid.length!==1||invoice.billing_start*1000!==anchor||
    !Number.isSafeInteger(invoice.paid_at)||invoice.paid_at*1000<anchor||
    invoice.paid_at>=invoice.billing_end||invoice.paid_at*1000>Date.now()||
    invoice.amount_paid!==subscription.amount_paise||
    !/^pay_[A-Za-z0-9]+$/.test(invoice.payment_id||'')||
    history.items.some(item=>billing.renewalInvoiceUnresolved(item,subscription.amount_paise))){
  throw new Error('renewal_payment_requires_review');
 }

 const payment=await gateway.payment(invoice.payment_id);
 if(payment?.invoice_id!==invoice.id)throw new Error('invoice_requires_review');
 const {p_id,...verified}=billing.verifyInvoice({...subscription,provider_subscription_id:remote.id},invoice,payment);
 await billing.result(db.rpc('apply_verified_first_same_plan_renewal',{
  ...verified,p_replacement:intent.id,p_owner:subscription.owner_user_id,p_provider:remote.id,
  p_provider_paid_at:new Date(invoice.paid_at*1000).toISOString(),
  p_record_usage:process.env.AI_WALLET_FOUNDATION_ENABLED==='true'
 }));
 return billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
}
async function reconcileSamePlanClosure(subscription,intent,remote,{db,gateway}){
 const history=await gateway.invoices(intent.provider_subscription_id);
 if(!Array.isArray(history.items)||history.complete!==true)throw new Error('invoice_list_requires_review');
 const paid=history.items.filter(invoice=>billing.isRecurringPaidInvoice(invoice,subscription.amount_paise));
 const unresolved=history.items.filter(invoice=>billing.renewalInvoiceUnresolved(invoice,subscription.amount_paise));
 const issuedOnly=unresolved.every(invoice=>invoice.status==='issued' && invoice.amount_paid===0 && invoice.payment_id==null);
 if(remote.status!=='completed' && paid.length===0 && issuedOnly){
  if(remote.paid_count!==0)throw new Error('renewal_payment_evidence_pending');
  if(unresolved.length)throw new Error('renewal_invoice_closure_pending');
 }
 const requiresReview=remote.status==='completed'||paid.length>0||unresolved.length>0;
 const reported=paid.length===1?paid[0]:paid.length===0&&unresolved.length===1?unresolved[0]:null;
 const invoice=reported?.subscription_id===intent.provider_subscription_id?reported:null;
 const applied=await billing.result(db.rpc('record_same_plan_renewal_terminal_observation',{
  p_subscription:subscription.id,p_replacement:intent.id,p_predecessor:intent.old_provider_subscription_id,
  p_provider:intent.provider_subscription_id,p_expected_status:intent.provider_status,
  p_expected_cancel_requested_at:intent.cancel_requested_at??null,p_terminal_status:remote.status,
  p_requires_review:requiresReview,p_invoice:invoice?.id??null,p_payment:invoice?.payment_id??null
 }));
 if(!applied)throw new Error('renewal_terminal_observation_superseded');
 if(requiresReview)throw new Error('renewal_payment_requires_review');
 return billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
}
async function refresh(owner,deps=billing.dependencies()){
 const {isWorkspaceTeamMode}=require('../middleware/workspacePermission.middleware');
 const {readOwnerSubscription,assertCurrentBillingOwner}=require('./subscriptionOwnerRead.service');
 const s=await billing.result(readOwnerSubscription(deps.db,owner,'*'));
 await assertCurrentBillingOwner(deps.db,owner);
 if(!s)throw new Error('renewal_not_ready');
 const replacement=await reconcileReplacement(s,deps,{refreshActor:isWorkspaceTeamMode()?owner.userId:null});
 await assertCurrentBillingOwner(deps.db,owner);
 return replacement;
}
async function refreshProviderReplacement({subscriptionId,replacementId},deps=billing.dependencies()){
 if(!subscriptionId||!replacementId)throw new Error('renewal_provider_binding_required');
 const s=await billing.result(deps.db.from('billing_subscriptions').select('*')
  .eq('id',subscriptionId).maybeSingle());
 if(!s)return null;
 return reconcileReplacement(s,deps,{expectedReplacementId:replacementId});
}
async function reconcileReplacement(s,deps,{expectedReplacementId,refreshActor}={}){
 const {db,gateway}=deps;
 let intent=await openIntent(db,s.id);
 if(!intent||(expectedReplacementId&&intent.id!==expectedReplacementId))return null;
 if(intent.downgrade_handoff_started_at&&!intent.downgrade_create_claimed_at){
  if(refreshActor&&(intent.consenting_user_id||intent.downgrade_owner_user_id||s.owner_user_id)!==refreshActor)
   throw new Error('workspace_access_denied');
  return advanceActiveDowngrade(s,intent,deps);
 }
 if(s.cancel_requested_at&&!intent.cancel_requested_at&&!sameCancellation(s,intent)){
  await billing.result(db.rpc('request_subscription_cancellation',{p_brand:s.brand_id,p_owner:s.owner_user_id}));
  intent=await openIntent(db,s.id);
  if(!intent||(expectedReplacementId&&intent.id!==expectedReplacementId))return null;
 }
 if(!intent.provider_subscription_id){
  const recovered=await gateway.recoverRenewal(intent.id);
  if(!recovered)throw new Error('renewal_creation_requires_review');
  if(!ID.test(recovered.id||'')||!(intent.reactivation_checkout_expires_at
   ? matchesReactivation(recovered,intent)
   : intent.downgrade_plan ? matchesScheduledReplacement(recovered,intent)
   : recovered.plan_id===intent.provider_plan_id && recovered.start_at*1000===Date.parse(intent.scheduled_start_at)))
   throw new Error('renewal_mismatch');
  intent=await billing.result(db.from('billing_mandate_replacements')
   .update({provider_subscription_id:recovered.id,provider_status:recovered.status})
   .eq('id',intent.id).is('provider_subscription_id',null).select().single());
 }
 if(intent.reactivation_checkout_expires_at)return refreshReactivation(s,intent,deps);
 const observedAt=new Date().toISOString();
 let remote=await gateway.get(intent.provider_subscription_id);
 if(intent.downgrade_plan){
  if(remote.id!==intent.provider_subscription_id||!matchesScheduledReplacement(remote,intent))throw new Error('renewal_mismatch');
  return refreshScheduledDowngrade(s,intent,remote,observedAt,deps);
 }
 if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
  remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at))
  throw new Error('renewal_mismatch');
 if(intent.cancel_requested_at&&!terminalMandateStatuses.has(remote.status)){
  if(['active','pending','halted'].includes(remote.status))
   await billing.result(db.from('billing_subscriptions').update({review_required:true})
    .eq('id',s.id).eq('provider_subscription_id',intent.old_provider_subscription_id));
  await gateway.cancel(intent.provider_subscription_id);
  remote=await gateway.get(intent.provider_subscription_id);
  if(remote.id!==intent.provider_subscription_id||remote.plan_id!==intent.provider_plan_id||
   remote.quantity!==1||remote.start_at*1000!==Date.parse(intent.scheduled_start_at)||
   !terminalMandateStatuses.has(remote.status))
   throw new Error('renewal_cancellation_pending');
 }
 if(terminalMandateStatuses.has(remote.status))return reconcileSamePlanClosure(s,intent,remote,deps);
 if(remote.status==='active'){
  try{return await applyFirstSamePlanRenewal(s,intent,remote,deps);}
  catch(error){
   if(!['P0001','23505'].includes(error.code)&&
      !['renewal_payment_requires_review','invoice_requires_review'].includes(error.message))throw error;
  }
 }
 if(['active','pending','halted'].includes(remote.status)){
  // A charge-capable replacement before the verified switch needs a visible
  // financial review, not only a failing webhook or background request.
  await billing.result(db.from('billing_subscriptions').update({review_required:true})
   .eq('id',s.id).eq('provider_subscription_id',intent.old_provider_subscription_id));
  await billing.result(db.from('billing_mandate_replacements').update({provider_status:remote.status})
   .eq('id',intent.id).eq('provider_subscription_id',intent.provider_subscription_id)
   .eq('provider_status',intent.provider_status).is('activated_at',null).is('closed_at',null));
  throw new Error('renewal_payment_requires_review');
 }
 const patch={provider_status:remote.status};
 intent=await billing.result(db.from('billing_mandate_replacements').update(patch)
  .eq('id',intent.id).eq('provider_subscription_id',intent.provider_subscription_id).eq('provider_status',intent.provider_status)
  .is('activated_at',null).is('closed_at',null).select().maybeSingle())||
  await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 if(remote.status==='authenticated'&&intent.provider_status==='authenticated'&&!intent.cancel_requested_at&&!intent.closed_at&&!intent.activated_at){
  await billing.result(db.rpc('activate_renewal_mandate',{p_replacement:intent.id}));
  intent=await billing.result(db.from('billing_mandate_replacements').select('*').eq('id',intent.id).single());
 }
 return intent;
}
module.exports={CONSENT,DOWNGRADE_CONSENT,ACTIVE_DOWNGRADE_CONSENT,downgradeEnabled,activeDowngradeEnabled,REACTIVATION_CONSENT,reactivationEnabled,matchesReactivation,matchesScheduledReplacement,publicState,openIntent,downgradeRecoveryLink,start,refresh,refreshProviderReplacement};
