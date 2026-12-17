const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { result } = require('./subscriptionBilling.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund } = require('./razorpayRefundEvidence.service');
const upgradeHistory = require('./paidUpgradeMandateHistory.service');

function paymentLedger(db,paymentId) {
  return result(db.from('billing_subscription_payments').select('invoice_id,amount_paise')
    .eq('payment_id',paymentId).maybeSingle());
}

async function recordBeforePosting(db, provider, claimed, payment) {
  if (!/^inv_[A-Za-z0-9]+$/.test(payment.invoice_id || '')) return null;
  const invoice = await provider.invoice(payment.invoice_id);
  if (!/^sub_[A-Za-z0-9]+$/.test(invoice?.subscription_id || '') ||
      !Number.isSafeInteger(invoice.billing_start) || !Number.isSafeInteger(invoice.billing_end)) return null;
  const current = await result(db.from('billing_subscriptions').select('id')
    .eq('provider_subscription_id',invoice.subscription_id).maybeSingle());
  const replacement = current ? null : await result(db.from('billing_mandate_replacements').select('subscription_id')
    .eq('provider_subscription_id',invoice.subscription_id).is('activated_at',null).is('closed_at',null).maybeSingle());
  const historical = current || replacement ? [] : await upgradeHistory.listMandates({db,result,providerId:invoice.subscription_id});
  if (historical.length > 1) throw new Error('unposted_subscription_refund_mandate_ambiguous');
  const mandate = historical[0];
  const subscriptionId = current?.id ?? replacement?.subscription_id ?? mandate?.subscription_id;
  if (!subscriptionId) return null;
  if (invoice.id !== payment.invoice_id || invoice.payment_id !== payment.id || !invoice.order_id ||
      invoice.order_id !== payment.order_id || invoice.status !== 'paid' || invoice.amount_paid !== payment.amount ||
      invoice.amount !== payment.amount || invoice.currency !== payment.currency || invoice.billing_end <= invoice.billing_start) {
    throw new Error('unposted_subscription_refund_evidence_mismatch');
  }
  if (mandate) upgradeHistory.verifyIdentity(await provider.get(mandate.provider_id),mandate);
  const refund = await provider.refund(payment.id, claimed.id);
  verifyProcessedRefund(claimed, refund);
  const state = await result(db.rpc('record_unposted_subscription_refund', {
    p_id: subscriptionId, p_provider: invoice.subscription_id, p_invoice: invoice.id,
    p_payment: payment.id, p_refund: refund.id, p_payment_amount: payment.amount,
    p_refund_amount: refund.amount, p_currency: refund.currency, p_cumulative_refunded: payment.amount_refunded
  }));
  return { state, refund };
}

async function recordProcessedRefund(event, db, gateway) {
  const claimed = processedRefund(event);
  if (!claimed) return false;

  let ledgerPayment = await paymentLedger(db, claimed.payment_id);
  const provider = gateway || createSubscriptionGateway({
    keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET
  });
  const payment = await provider.payment(claimed.payment_id);
  verifyRefundPayment(claimed, payment);
  let refund;
  if (!ledgerPayment) {
    const pending = await recordBeforePosting(db, provider, claimed, payment);
    if (!pending) return false;
    if (pending.state === 'recorded' || pending.state === 'already_recorded') return true;
    if (pending.state !== 'payment_already_posted') throw new Error('unposted_refund_record_failed');
    ledgerPayment = await paymentLedger(db, claimed.payment_id);
    if (!ledgerPayment) throw new Error('subscription_payment_not_found');
    refund = pending.refund;
  }
  refund ||= await provider.refund(claimed.payment_id, claimed.id);
  verifyProcessedRefund(claimed, refund);
  if (payment.invoice_id !== ledgerPayment.invoice_id || payment.amount !== ledgerPayment.amount_paise) {
    throw new Error('subscription_refund_evidence_mismatch');
  }
  await result(db.rpc('record_verified_subscription_refund', {
    p_refund: refund.id,
    p_payment: payment.id,
    p_invoice: ledgerPayment.invoice_id,
    p_amount: refund.amount,
    p_currency: refund.currency,
    p_cumulative_refunded: payment.amount_refunded
  }));
  return true;
}

module.exports = { recordProcessedRefund };
