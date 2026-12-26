const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { isScopedInrMandateTarget } = require('./inrMandateSetup.service');
const { verifyInvoice } = require('./subscriptionBilling.service');

const subscriptionId = /^sub_[A-Za-z0-9]{1,120}$/;
const invoiceId = /^inv_[A-Za-z0-9]{1,120}$/;
const paymentId = /^pay_[A-Za-z0-9]{1,120}$/;

// The mandate snapshot and signed receipt reference must come from trusted
// server evidence. The RPC rechecks the original-currency mandate and cycle.
async function recordRegionalPaidCycle({ brandId, mandate, signedReceipt }, { db, gateway, adjustments, env = process.env }) {
  const scopedInr = isScopedInrMandateTarget(brandId, env) &&
    env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED === 'true' &&
    env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT === env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT;
  if (!creditOfferEnabled(env) || (env.BILLING_TEST_ENABLED !== 'true' && !scopedInr) ||
      env.REGIONAL_PAID_CYCLE_TEST_ENABLED !== 'true' || env.REGIONAL_PAID_CYCLE_TEST_BRAND !== brandId ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
      gateway?.keyId !== env.RAZORPAY_KEY_ID || adjustments?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_paid_cycle_unavailable');
  }
  if (typeof brandId !== 'string' || brandId === 'teviq' || !/^[A-Za-z0-9_-]{1,200}$/.test(brandId) ||
      !subscriptionId.test(mandate?.providerSubscriptionId || '') ||
      !/^plan_[A-Za-z0-9]+$/.test(mandate.providerPlanId || '') ||
      !invoiceId.test(signedReceipt?.invoiceId || '') || !paymentId.test(signedReceipt?.paymentId || '') ||
      signedReceipt.providerSubscriptionId !== mandate.providerSubscriptionId ||
      !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(signedReceipt.reference || '') ||
      !['INR', 'USD'].includes(mandate.currency) || (scopedInr && mandate.currency !== 'INR') || !Number.isSafeInteger(mandate.totalMinor) || mandate.totalMinor <= 0 ||
      !Number.isFinite(Date.parse(mandate.firstDebitAt))) throw new Error('regional_paid_cycle_evidence_invalid');

  const [remote, invoice, payment, refunds, disputes] = await Promise.all([
    gateway.get(mandate.providerSubscriptionId),
    gateway.invoice(signedReceipt.invoiceId),
    gateway.payment(signedReceipt.paymentId),
    adjustments.refundsForPayment(signedReceipt.paymentId),
    adjustments.disputesForPayment(signedReceipt.paymentId)
  ]);
  if (remote?.id !== mandate.providerSubscriptionId || remote.entity !== 'subscription' ||
      remote.plan_id !== mandate.providerPlanId || remote.quantity !== 1 ||
      !Number.isSafeInteger(remote.start_at) || remote.start_at * 1000 !== Date.parse(mandate.firstDebitAt) || remote.notes?.teviq_workspace_id !== brandId ||
      (scopedInr && (!Number.isSafeInteger(remote.created_at) || remote.start_at - remote.created_at !== 72 * 3600 ||
        remote.expire_by !== remote.created_at + 6 * 3600 || !remote.notes?.teviq_mandate_setup_request_id)) ||
      invoice?.id !== signedReceipt.invoiceId || invoice.entity !== 'invoice' ||
      invoice.amount_paid !== mandate.totalMinor || invoice.amount_due !== 0 ||
      !Number.isSafeInteger(invoice.paid_at) || invoice.paid_at <= 0 || invoice.paid_at >= 253402300799 ||
      payment?.id !== signedReceipt.paymentId || payment.entity !== 'payment' || payment.invoice_id !== invoice.id ||
      payment.captured !== true || payment.refund_status !== null ||
      (payment.disputed !== undefined && payment.disputed !== false) || payment.dispute_id != null ||
      !Array.isArray(refunds) || refunds.length || !Array.isArray(disputes) || disputes.length) {
    throw new Error('regional_paid_cycle_evidence_invalid');
  }
  const invoiceTerms = verifyInvoice({
    provider_subscription_id: mandate.providerSubscriptionId, amount_paise: mandate.totalMinor,
    currency: mandate.currency, trial_ends_at: mandate.firstDebitAt
  }, invoice, payment);
  const { data, error } = await db.rpc('record_verified_regional_paid_cycle', {
    p_brand: brandId, p_subscription: mandate.providerSubscriptionId, p_payment: invoiceTerms.p_payment,
    p_invoice: invoiceTerms.p_invoice, p_currency: invoiceTerms.p_currency, p_total_minor: invoiceTerms.p_amount,
    p_start: invoiceTerms.p_start, p_end: invoiceTerms.p_end, p_paid_at: new Date(invoice.paid_at * 1000).toISOString(),
    p_receipt: signedReceipt.reference
  });
  if (error || !['recorded','already_recorded','mandate_unavailable','invoice_mismatch','invoice_conflict',
    'cycle_boundary_mismatch','signed_receipt_required'].includes(data)) throw new Error('regional_paid_cycle_unconfirmed');
  return data;
}

module.exports = { recordRegionalPaidCycle };
