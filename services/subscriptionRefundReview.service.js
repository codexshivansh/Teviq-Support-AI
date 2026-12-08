const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { result } = require('./subscriptionBilling.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund } = require('./razorpayRefundEvidence.service');

async function recordProcessedRefund(event, db, gateway) {
  const claimed = processedRefund(event);
  if (!claimed) return false;

  const ledgerPayment = await result(db.from('billing_subscription_payments')
    .select('invoice_id,amount_paise').eq('payment_id', claimed.payment_id).maybeSingle());
  if (!ledgerPayment) return false;

  const provider = gateway || createSubscriptionGateway({
    keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET
  });
  const [refund, payment] = await Promise.all([
    provider.refund(claimed.payment_id, claimed.id),
    provider.payment(claimed.payment_id)
  ]);
  verifyRefundPayment(claimed, payment);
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
