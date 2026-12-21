const {readOwnerSubscription,assertCurrentBillingOwner,mandateBelongsToBillingOwner}=require('./subscriptionOwnerRead.service');
const {creditSubscriptionPlan,creditSubscriptionTargeted}=require('./creditBillingCatalog.service');
const billing=require('./subscriptionBilling.service');

const snapshotColumns=['id','brand_id','owner_user_id','plan_version','currency','amount_paise','provider_subscription_id',
 'provider_plan_id','provider_start_at','provider_status','last_checked_at','trial_ends_at','access_started_at','paid_until',
 'credit_trial_units','cancel_requested_at','cancelled_at','retry_required','review_required','renewal_charge_review_required',
 'subscription_refund_review_required'];
const paymentColumns='payment_id,invoice_id,provider_subscription_id,amount_paise,period_start,period_end,provider_paid_at,created_at';
const methodNames=new Set(['card','upi','emandate']);
const cardNetworks=new Set(['American Express','Diners Club','Maestro','MasterCard','Mastercard','RuPay','Visa']);
const providerStatuses=new Set(['created','authenticated','active','pending','halted','paused','cancelled','completed','expired']);

function safeMethod(value){
 return methodNames.has(value)?value:null;
}
function availableMethods(payload){
 if(payload?.entity!=='methods'||!payload.recurring||typeof payload.recurring!=='object')return [];
 const {card,emandate,upi}=payload.recurring;
 const methods=[];
 if(card&&Object.values(card).some(networks=>Array.isArray(networks)&&networks.some(network=>cardNetworks.has(network))))methods.push('card');
 if(upi===true)methods.push('upi');
 if(emandate&&Object.values(emandate).some(bank=>Array.isArray(bank?.auth_types)&&bank.auth_types.length>0))methods.push('emandate');
 return methods;
}
function subscriptionUnderReview(s){
 return Boolean(s.review_required||s.renewal_charge_review_required||s.subscription_refund_review_required);
}
function mandateStatus(s,remote){
 if(subscriptionUnderReview(s))return 'under_review';
 if(s.cancelled_at||remote?.status==='cancelled')return 'cancelled';
 if(s.cancel_requested_at)return 'cancellation_pending';
 if(remote?.status==='completed'||remote?.status==='expired')return 'ended';
 if(remote?.status==='paused')return 'paused';
 if(remote?.status==='pending'||remote?.status==='halted')return 'payment_due';
 if(remote?.status==='active')return 'active';
 if(remote?.status==='authenticated')return 'authorized';
 return 'setup_required';
}

function creditScope(db,owner){
 const read=()=>billing.result(readOwnerSubscription(db,owner,snapshotColumns.join(',')));
 const assertOwner=()=>assertCurrentBillingOwner(db,owner);
 return {
  async current(){
   const subscription=await read();
   await assertOwner();
   if(subscription?.plan_version!==creditSubscriptionPlan.id)throw new Error('subscription_not_found');
   return subscription;
  },
  async unchanged(snapshot){
   const current=await read();
   await assertOwner();
   if(!current||snapshotColumns.some(key=>snapshot[key]!==current[key])){
    throw new Error('payment_method_details_changed');
   }
   return current;
  },
  async payer(subscription){
   return Boolean(subscription.provider_subscription_id)&&await mandateBelongsToBillingOwner(db,subscription,owner.userId);
  },
  assertOwner
 };
}

async function latestMandatePayment(db,subscription){
 return billing.result(db.from('billing_subscription_payments').select(paymentColumns)
  .eq('subscription_id',subscription.id).eq('provider_subscription_id',subscription.provider_subscription_id)
  .order('period_start',{ascending:false}).order('payment_id',{ascending:false}).limit(1).maybeSingle());
}
async function readLastPayment(gateway,s,payment){
 if(!payment||!/^pay_[A-Za-z0-9]+$/.test(payment.payment_id)||!/^inv_[A-Za-z0-9]+$/.test(payment.invoice_id))return null;
 try{
  const [invoice,providerPayment]=await Promise.all([gateway.invoice(payment.invoice_id),gateway.paymentWithCard(payment.payment_id)]);
  if(!billing.matchesPostedSubscriptionInvoice(payment,invoice,s.provider_subscription_id,s.currency)||
   !/^order_[A-Za-z0-9]+$/.test(invoice.order_id||'')||providerPayment?.id!==payment.payment_id||
   providerPayment.entity!=='payment'||providerPayment.order_id!==invoice.order_id||providerPayment.invoice_id!==payment.invoice_id||
   providerPayment.amount!==payment.amount_paise||providerPayment.currency!==s.currency||
   providerPayment.status!=='captured'||providerPayment.captured!==true)return null;
  const method=safeMethod(providerPayment.method);
  if(!method)return null;
  const summary={method,paidAt:payment.provider_paid_at??payment.created_at};
  const card=providerPayment.card;
  if(method==='card'&&/^card_[A-Za-z0-9]+$/.test(providerPayment.card_id||'')&&
   card?.entity==='card'&&card.id===providerPayment.card_id&&typeof card.last4==='string'&&/^\d{4}$/.test(card.last4)){
   summary.last4=card.last4;
   if(cardNetworks.has(card.network))summary.network=card.network;
  }
  return summary;
 }catch{return null;}
}
async function openReplacement(db,id){
 return billing.result(db.from('billing_mandate_replacements').select('id')
  .eq('subscription_id',id).is('activated_at',null).is('closed_at',null).limit(1).maybeSingle());
}
function verifiedNextDebit(s,remote,payment,now=Date.now()){
 if(remote?.entity!=='subscription'||remote.status!==s.provider_status||remote.has_scheduled_changes!==false||
  remote.ended_at!==null||!Number.isSafeInteger(remote.remaining_count)||remote.remaining_count<1||
  s.retry_required||s.cancel_requested_at||s.cancelled_at||subscriptionUnderReview(s)||
  !Number.isSafeInteger(remote.charge_at))return null;
 const chargeAt=remote.charge_at*1000;
 if(chargeAt<=now||chargeAt>8.64e15)return null;

 if(remote.status==='authenticated'){
  const accessStartedAt=Date.parse(s.access_started_at);
  if(s.paid_until||payment||!s.credit_trial_units||!Number.isFinite(accessStartedAt)||
   accessStartedAt>now||accessStartedAt>chargeAt-billing.FULL_TRIAL_MS||
   chargeAt!==Date.parse(s.trial_ends_at)||chargeAt!==remote.start_at*1000||
   remote.paid_count!==0||remote.current_start!==null||remote.current_end!==null)return null;
  return {kind:'first_charge',at:new Date(chargeAt).toISOString()};
 }

 const periodStart=Date.parse(payment?.period_start);
 if(remote.status!=='active'||!Number.isSafeInteger(remote.paid_count)||remote.paid_count<1||
  !Number.isSafeInteger(remote.current_start)||!Number.isSafeInteger(remote.current_end)||
  !Number.isFinite(periodStart)||periodStart>now||
  payment.amount_paise!==s.amount_paise||periodStart!==remote.current_start*1000||
  chargeAt!==Date.parse(s.paid_until)||chargeAt!==Date.parse(payment.period_end)||
  chargeAt!==remote.current_end*1000)return null;
 return {kind:'renewal',at:new Date(chargeAt).toISOString()};
}

async function readCreditDebitSchedule(owner,{db,gateway}=billing.dependencies()){
 const scope=creditScope(db,owner);
 const s=await scope.current();
 if(!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||'')||!await scope.payer(s)){
  await scope.unchanged(s);
  return {nextDebit:null};
 }
 const remote=await billing.readMandate(gateway,s);
 const [payment,replacement]=await Promise.all([latestMandatePayment(db,s),openReplacement(db,s.id)]);
 const current=await scope.unchanged(s);
 if(!await scope.payer(current))throw new Error('payment_method_details_changed');
 await scope.assertOwner();
 return {nextDebit:replacement?null:verifiedNextDebit(current,remote,payment)};
}

function canChangeCard(s,remote,status){
 if(!creditSubscriptionTargeted(s.brand_id)||safeMethod(remote?.payment_method)!=='card'||
  remote.has_scheduled_changes!==false||s.provider_status!==remote.status||s.retry_required||
  s.cancel_requested_at||s.cancelled_at||subscriptionUnderReview(s))return false;
 return (status==='active'&&Date.parse(s.paid_until)>Date.now())||
  (status==='authorized'&&!s.paid_until&&Boolean(s.access_started_at)&&billing.trialAccessEnd(s)>Date.now());
}
async function readRecoveryUrl(s,remote,gateway){
 if(!['pending','halted'].includes(remote.status)||!['pending','halted'].includes(s.provider_status)||
  s.cancel_requested_at||s.cancelled_at||s.retry_required||subscriptionUnderReview(s))return null;
 if(billing.renewalRecoveryEligible(s))return billing.verifiedRenewalRecoveryUrl(remote);
 if(s.paid_until||!s.credit_trial_units||!s.access_started_at||Date.parse(s.trial_ends_at)>Date.now())return null;
 try{
  const history=await gateway.invoices(s.provider_subscription_id);
  if(history.complete!==true||!Array.isArray(history.items)||!billing.verifiedCreditFailureInvoice(s,history.items))return null;
  return billing.verifiedRenewalRecoveryUrl(remote);
 }catch{return null;}
}

async function readCreditPaymentMethod(owner,{db,gateway}=billing.dependencies()){
 const scope=creditScope(db,owner);
 const s=await scope.current();
 const mandateOwned=await scope.payer(s);
 const [remote,methods]=await Promise.all([
  s.provider_subscription_id?billing.readMandate(gateway,s):null,
  Promise.resolve().then(()=>gateway.recurringMethods()).catch(()=>null)
 ]);
 if(remote&&!providerStatuses.has(remote.status))throw new Error('payment_method_unavailable');
 const status=mandateStatus(s,remote);
 const payment=mandateOwned?await latestMandatePayment(db,s):null;
 const [lastPayment,recoveryUrl]=await Promise.all([
  payment?readLastPayment(gateway,s,payment):null,
  mandateOwned&&status==='payment_due'?readRecoveryUrl(s,remote,gateway):null
 ]);
 const possibleDebit=mandateOwned&&/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||'')
  ?verifiedNextDebit(s,remote,payment):null;
 const [currentPayment,replacement]=await Promise.all([
  payment?latestMandatePayment(db,s):null,
  recoveryUrl||possibleDebit||(mandateOwned&&canChangeCard(s,remote,status))?openReplacement(db,s.id):null
 ]);
 const current=await scope.unchanged(s);
 if(await scope.payer(current)!==mandateOwned)throw new Error('payment_method_details_changed');
 await scope.assertOwner();
 const paymentUnchanged=payment&&currentPayment&&Object.keys(payment).every(key=>payment[key]===currentPayment[key]);
 return {status,method:mandateOwned&&['authorized','active','payment_due','paused','cancellation_pending'].includes(status)
  ? safeMethod(remote?.payment_method):null,
  lastPayment:paymentUnchanged?lastPayment:null,
  nextDebit:possibleDebit&&!replacement&&(possibleDebit.kind==='first_charge'||paymentUnchanged)
   ?verifiedNextDebit(current,remote,currentPayment):null,
  supportedMethods:availableMethods(methods),
  managedByOtherOwner:Boolean(remote&&!mandateOwned),
  recoveryUrl:replacement?null:recoveryUrl,canChangeCard:mandateOwned&&canChangeCard(current,remote,status)&&!replacement};
}

async function prepareCreditCardChange(owner,{db,gateway}=billing.dependencies()){
 const scope=creditScope(db,owner);
 const s=await scope.current();
 if(!creditSubscriptionTargeted(s.brand_id)||!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||'')||
  !await scope.payer(s)||await openReplacement(db,s.id))throw new Error('card_change_unavailable');

 const remote=await billing.readMandate(gateway,s);
 const current=await scope.unchanged(s);
 if(!canChangeCard(current,remote,mandateStatus(current,remote))||
  !await scope.payer(current)||await openReplacement(db,current.id))throw new Error('card_change_unavailable');
 await scope.unchanged(current);
 return {keyId:gateway.keyId,subscriptionId:current.provider_subscription_id};
}
module.exports={readCreditPaymentMethod,readCreditDebitSchedule,prepareCreditCardChange};
