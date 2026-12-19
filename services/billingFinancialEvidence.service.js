const { plans } = require('./billingCatalog.service');
const { matchesReactivation, matchesScheduledReplacement } = require('./renewalMandate.service');
const { isRecurringPaidInvoice, isPartialSubscriptionRefund, renewalInvoiceUnresolved } = require('./subscriptionBilling.service');
const upgradeHistory = require('./paidUpgradeMandateHistory.service');

// Evidence only: never infer financial resolution from a subscription status.
// Payment fields follow https://razorpay.com/docs/api/payments/fetch-with-id/.
const NON_PAID_INVOICE_STATUSES=new Set(['draft','issued','partially_paid','cancelled','expired','deleted']);
function evidenceError(message) {
 const error=new Error(message);error.statusCode=409;return error;
}
async function readRecordedRefunds({db,result,ledger}) {
 const payments=new Map(ledger.map(row=>[row.payment_id,row.amount_paise]));
 const byPayment=new Map();
 if (payments.size===0) return byPayment;
 const rows=await result(db.from('billing_subscription_refund_events')
  .select('provider_refund_id,payment_id,amount_paise,currency,recorded_at')
  .in('payment_id',[...payments.keys()]).order('recorded_at').order('provider_refund_id').limit(201));
 if (!Array.isArray(rows)||rows.length>=201) throw evidenceError('Recorded refunds exceed the review limit.');
 for (const row of rows) {
  const amount=payments.get(row.payment_id);
  if (!Number.isSafeInteger(amount)||!Number.isSafeInteger(row.amount_paise)||row.amount_paise<=0||row.currency!=='INR') {
   throw evidenceError('Refund ledger contains invalid payment evidence.');
  }
  const recorded=byPayment.get(row.payment_id)||{amountPaise:0,events:[]};
  recorded.amountPaise+=row.amount_paise;
  if (recorded.amountPaise>amount) throw evidenceError('Recorded refunds exceed the captured payment.');
  recorded.events.push({refundId:row.provider_refund_id,amountPaise:row.amount_paise,recordedAt:row.recorded_at});
  byPayment.set(row.payment_id,recorded);
 }
 return byPayment;
}
async function readUnpostedUpgradeRefunds({db,result,subscriptionId,upgradeIds}) {
 if(upgradeIds.length===0)return [];
 const rows=await result(db.from('billing_unposted_subscription_refunds')
  .select('provider_refund_id,provider_subscription_id,invoice_id,payment_id,amount_paise,currency,recorded_at')
  .eq('subscription_id',subscriptionId).in('provider_subscription_id',upgradeIds)
  .order('recorded_at').order('provider_refund_id').limit(201));
 if(!Array.isArray(rows)||rows.length>=201)throw evidenceError('Unposted refunds exceed the review limit.');
 return rows;
}
async function inspectCurrentMandate({subscription,gateway,ledger,budget={remaining:100},upgradeMandate=false,transfer=false}) {
 const history=await gateway.invoices(subscription.provider_subscription_id);
 if(!Array.isArray(history?.items)||history.complete!==true||history.items.length>100)
  throw evidenceError('Invoice history could not be completely inspected within the review limit. Escalate for review.');
 if(!Array.isArray(ledger)||ledger.length>=101)
  throw evidenceError('Local payment history exceeds the review limit. Escalate for review.');
 if(history.items.length>budget.remaining)throw evidenceError('Combined invoice history exceeds the review limit.');
 budget.remaining-=history.items.length;
 const recorded=new Map(ledger.map(row=>[row.invoice_id,row]));
 const seenInvoices=new Set(),seenPayments=new Set(),invoices=[],nonPaidInvoices=[],nonPaidLedgerInvoiceIds=[],unresolvedInvoiceIds=[];
 for(const invoice of history.items){
  if(!/^inv_[a-zA-Z0-9]+$/.test(invoice?.id||'')||invoice.subscription_id!==subscription.provider_subscription_id||seenInvoices.has(invoice.id))
   throw evidenceError('Invoice identity did not match this mandate.');
  seenInvoices.add(invoice.id);
  if(invoice.status!=='paid'){
   const hasReportedAmount=invoice.currency===subscription.currency &&
    Number.isSafeInteger(invoice.amount_paid) && invoice.amount_paid>=0;
   nonPaidInvoices.push({invoiceId:invoice.id,
    status:NON_PAID_INVOICE_STATUSES.has(invoice.status)?invoice.status:'unknown',
    reportedPaidPaise:hasReportedAmount?invoice.amount_paid:null,
    currency:hasReportedAmount?invoice.currency:null});
   if(recorded.has(invoice.id))nonPaidLedgerInvoiceIds.push(invoice.id);
   if((upgradeMandate && renewalInvoiceUnresolved(invoice,subscription.amount_paise)) ||
      (transfer && (!['expired','cancelled','deleted'].includes(invoice.status)||invoice.amount_paid!==0)))unresolvedInvoiceIds.push(invoice.id);
   continue;
  }
  if(!/^pay_[a-zA-Z0-9]+$/.test(invoice.payment_id||'')||seenPayments.has(invoice.payment_id))
   throw evidenceError('Paid invoice has missing or duplicate payment evidence.');
  seenPayments.add(invoice.payment_id);
  const payment=await gateway.payment(invoice.payment_id);
  if(payment?.id!==invoice.payment_id||!invoice.order_id||payment.order_id!==invoice.order_id||
   !Number.isSafeInteger(payment.amount)||payment.amount<=0||payment.amount!==invoice.amount||
   (transfer && (invoice.amount_paid!==payment.amount||invoice.amount_due!==0||payment.invoice_id!==invoice.id))||
   (upgradeMandate && (invoice.amount_paid!==payment.amount || invoice.amount_due!==0 ||
    (payment.invoice_id!=null && payment.invoice_id!==invoice.id)))||
   payment.currency!==invoice.currency||payment.currency!==subscription.currency||
   !['captured','refunded'].includes(payment.status)||
   !Number.isSafeInteger(payment.amount_refunded)||payment.amount_refunded<0||payment.amount_refunded>payment.amount)
   throw evidenceError('Payment evidence did not match its invoice. No financial check was recorded.');
  const row=recorded.get(invoice.id);
  const ledgerDifferences=[];
  if(row){
   if(row.payment_id!==payment.id)ledgerDifferences.push('payment');
   if(row.amount_paise!==payment.amount)ledgerDifferences.push('amount');
   if(row.provider_subscription_id!==subscription.provider_subscription_id)ledgerDifferences.push('mandate');
   if(isPartialSubscriptionRefund(payment.status,payment.amount,payment.amount_refunded) &&
    (payment.invoice_id!==invoice.id || invoice.amount_paid!==payment.amount)) ledgerDifferences.push('invoice');
   if(!Number.isSafeInteger(invoice.billing_start)||!Number.isSafeInteger(invoice.billing_end)||
    invoice.billing_end<=invoice.billing_start||
    Date.parse(row.period_start)!==invoice.billing_start*1000||
    Date.parse(row.period_end)!==invoice.billing_end*1000)ledgerDifferences.push('period');
  }
  const outsideRecurringLedger = !row && Number.isSafeInteger(subscription.amount_paise) &&
   !isRecurringPaidInvoice(invoice,subscription.amount_paise);
  invoices.push({invoiceId:invoice.id,paymentId:payment.id,amountPaise:payment.amount,
   refundedPaise:payment.amount_refunded,currency:payment.currency,paymentStatus:payment.status,
   ledgerStatus:outsideRecurringLedger?'outside_recurring_ledger':!row?'not_recorded':ledgerDifferences.length?'mismatch':'matches',ledgerDifferences});
 }
 return {scope:'current_mandate_only',complete:true,invoiceCount:history.items.length,
  paidInvoices:invoices,nonPaidInvoices,missingProviderInvoiceIds:ledger.filter(row=>!seenInvoices.has(row.invoice_id)).map(row=>row.invoice_id),
  nonPaidLedgerInvoiceIds,...((upgradeMandate||transfer)?{unresolvedInvoiceIds}:{}),resolutionVerified:false};
}
async function inspectSubscriptionMandates({subscription,gateway,db,result,transfer=false}) {
 const [archive,replacements,ledger,upgrades]=await Promise.all([
  result(db.from('billing_subscription_attempt_archive').select('provider_subscription_id,trial_ends_at,provider_plan_id,amount_paise').eq('subscription_id',subscription.id).limit(21)),
  result(db.from('billing_mandate_replacements').select('id,subscription_id,created_at,old_provider_subscription_id,provider_subscription_id,provider_plan_id,plan_version,scheduled_start_at,activated_at,closed_at,previous_provider_plan_id,previous_provider_start_at,previous_amount_paise,reactivation_plan,reactivation_checkout_expires_at,downgrade_plan').eq('subscription_id',subscription.id).limit(21)),
  result(db.from('billing_subscription_payments').select('invoice_id,payment_id,amount_paise,provider_subscription_id,period_start,period_end').eq('subscription_id',subscription.id).limit(101)),
  upgradeHistory.listMandates({db,result,subscriptionId:subscription.id,transfer})
 ]);
 if(!Array.isArray(archive)||!Array.isArray(replacements)||!Array.isArray(ledger)||archive.length>=21||replacements.length>=21||ledger.length>=101)
  throw evidenceError('Recorded mandate history exceeds the review limit.');
 const mandates=new Map();
 const upgradeMandates=new Map();
 function add(id,planId,startAt,kind,amount=subscription.amount_paise,immediateCheckout=null,scheduledDowngrade=null){
  if(!/^sub_[a-zA-Z0-9]+$/.test(id||'')||(!Number.isFinite(Date.parse(startAt))&&!immediateCheckout))
   throw evidenceError('A recorded mandate is missing identity or scheduling evidence.');
  const previous=mandates.get(id);
  if(previous&&(previous.planId!==planId||(previous.startAt!==startAt&&Date.parse(previous.startAt)!==Date.parse(startAt))))
   throw evidenceError('Recorded mandate history contains conflicting identities.');
  if(!previous)mandates.set(id,{id,planId,startAt,kind,amount,immediateCheckout,scheduledDowngrade});
 }
 add(subscription.provider_subscription_id,subscription.provider_plan_id,subscription.provider_start_at||subscription.trial_ends_at,'current');
 for(const item of upgrades){
  if(upgradeMandates.has(item.provider_id)||item.currency!==subscription.currency||item.provider_id===subscription.provider_subscription_id)
   throw evidenceError('Paid upgrade mandate history conflicts with the current subscription.');
  upgradeMandates.set(item.provider_id,item);
  add(item.provider_id,item.plan_id,item.start_at,item.kind,item.amount_paise);
 }
 for(const item of archive)add(item.provider_subscription_id,item.provider_plan_id || subscription.provider_plan_id,item.trial_ends_at,'earlier_attempt',item.amount_paise ?? subscription.amount_paise);
 for(const item of replacements){
  // A timed-out create can have an unlinked provider mandate. Do not declare
  // the recorded history complete until reconciliation recovers its identity.
  if(!item.provider_subscription_id)throw evidenceError('A replacement mandate still needs identity recovery.');
  add(item.provider_subscription_id,item.provider_plan_id,item.scheduled_start_at,'replacement',
   item.downgrade_plan?.amount_paise??item.reactivation_plan?.amount_paise??plans.find(plan=>plan.id===item.plan_version)?.amount_paise??subscription.amount_paise,
   item.reactivation_checkout_expires_at?item:null,item.downgrade_plan?item:null);
 }
 for(const item of replacements){
  if(!mandates.has(item.old_provider_subscription_id))
   add(item.old_provider_subscription_id,item.previous_provider_plan_id||item.provider_plan_id||subscription.provider_plan_id,
    item.previous_provider_start_at||subscription.trial_ends_at,'earlier_mandate',
    item.previous_amount_paise??plans.find(plan=>plan.id===item.plan_version)?.amount_paise??subscription.amount_paise);
 }
 if(mandates.size>20||ledger.some(row=>!mandates.has(row.provider_subscription_id)))
  throw evidenceError('Local payments refer to an unverified or oversized mandate history.');
 const [refunds,unpostedRefunds]=await Promise.all([
  readRecordedRefunds({db,result,ledger}),
  readUnpostedUpgradeRefunds({db,result,subscriptionId:subscription.id,upgradeIds:[...upgradeMandates.keys()]})
 ]);
 const unpostedByPayment=new Map();
 for(const row of unpostedRefunds){
  const events=unpostedByPayment.get(row.payment_id)||[];
  events.push(row);
  unpostedByPayment.set(row.payment_id,events);
 }
 const budget={remaining:100},snapshots=[],paymentIds=new Set(),invoiceIds=new Set();
 for(const mandate of mandates.values()){
  const remote=await gateway.get(mandate.id);
  const providerStartMs=remote?.start_at*1000;
  const scheduledStartMatches=mandate.startAt
   ? providerStartMs===Date.parse(mandate.startAt)
   : remote?.start_at===null || (Number.isSafeInteger(remote?.start_at) &&
     providerStartMs>=Math.floor(Date.parse(mandate.immediateCheckout?.created_at)/1000)*1000 &&
     providerStartMs<Date.parse(mandate.immediateCheckout?.reactivation_checkout_expires_at));
  if(remote?.id!==mandate.id||remote.plan_id!==mandate.planId||remote.quantity!==1||!scheduledStartMatches||
   (mandate.immediateCheckout&&!matchesReactivation(remote,mandate.immediateCheckout))||
   (mandate.scheduledDowngrade&&!matchesScheduledReplacement(remote,mandate.scheduledDowngrade))||
   !/^[a-z_]{1,30}$/.test(remote.status||''))
   throw evidenceError('Provider mandate did not match the recorded history.');
  const upgrade=upgradeMandates.get(mandate.id);
  if(upgrade)upgradeHistory.verifyIdentity(remote,upgrade);
  const mandateLedger=ledger.filter(row=>row.provider_subscription_id===mandate.id);
  const financial=await inspectCurrentMandate({subscription:{...subscription,provider_subscription_id:mandate.id,amount_paise:mandate.amount},gateway,
   ledger:mandateLedger,budget,upgradeMandate:Boolean(upgrade),transfer});
  for(const invoice of financial.paidInvoices){
   if(paymentIds.has(invoice.paymentId)||invoiceIds.has(invoice.invoiceId))throw evidenceError('Payment evidence was reused across mandates.');
   paymentIds.add(invoice.paymentId);invoiceIds.add(invoice.invoiceId);
   const audit=refunds.get(invoice.paymentId);
   if(invoice.ledgerStatus==='matches' && (audit||invoice.refundedPaise>0)){
    const recordedPaise=audit?.amountPaise??0;
    invoice.refundAudit={recordedPaise,events:audit?.events??[],status:
     recordedPaise===invoice.refundedPaise?'matches':recordedPaise<invoice.refundedPaise?'provider_ahead':'ledger_ahead'};
   }
   const unposted=unpostedByPayment.get(invoice.paymentId);
   if(unposted){
    if(unposted.some(row=>row.provider_subscription_id!==mandate.id||row.invoice_id!==invoice.invoiceId||
      row.currency!==invoice.currency||!Number.isSafeInteger(row.amount_paise)||row.amount_paise<=0)) {
     throw evidenceError('Unposted refunds did not match the verified invoice.');
    }
    const recordedPaise=unposted.reduce((total,row)=>total+row.amount_paise,0);
    if(recordedPaise>invoice.amountPaise)throw evidenceError('Unposted refunds exceed the captured payment.');
    invoice.unpostedRefundAudit={recordedPaise,events:unposted.map(row=>({
     refundId:row.provider_refund_id,amountPaise:row.amount_paise,recordedAt:row.recorded_at
    })),status:recordedPaise===invoice.refundedPaise?'matches':recordedPaise<invoice.refundedPaise?'provider_ahead':'ledger_ahead'};
    unpostedByPayment.delete(invoice.paymentId);
   }
  }
  const review=upgrade && upgradeHistory.reviewState({remote,mandate:upgrade,financial,ledger:mandateLedger});
  snapshots.push({subscriptionId:mandate.id,status:remote.status,kind:mandate.kind,...financial,
   ...(review?{chargeReviewRequired:review.charge,refundReviewRequired:review.refund}:{})});
 }
 if(unpostedByPayment.size>0)throw evidenceError('Unposted refunds are missing verified invoice history.');
 return {scope:'recorded_subscription_mandates',complete:true,mandates:snapshots,
  invoiceCount:100-budget.remaining,resolutionVerified:false};
}
async function verifyTransferMandateClosure({subscription,gateway,db,result}) {
 if(!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId||''))return false;
 const evidence=await inspectSubscriptionMandates({subscription,gateway,db,result,transfer:true});
 return evidence.mandates.some(mandate=>mandate.subscriptionId===subscription.provider_subscription_id &&
  mandate.status===subscription.provider_status) && evidence.mandates.every(mandate=>
  ['cancelled','completed','expired'].includes(mandate.status) &&
  !mandate.chargeReviewRequired && !mandate.refundReviewRequired &&
  !mandate.missingProviderInvoiceIds.length && !mandate.nonPaidLedgerInvoiceIds.length &&
  !mandate.unresolvedInvoiceIds.length && mandate.paidInvoices.every(invoice=>
   invoice.ledgerStatus==='matches'
    ? (!invoice.refundAudit||invoice.refundAudit.status==='matches') && !invoice.unpostedRefundAudit
    : invoice.ledgerStatus==='outside_recurring_ledger' && invoice.paymentStatus==='refunded' &&
      invoice.refundedPaise===invoice.amountPaise
  ));
}
module.exports={inspectCurrentMandate,inspectSubscriptionMandates,verifyTransferMandateClosure};
