const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund } = require('./razorpayRefundEvidence.service');

async function markProcessedRefundForReview(event, db, gateway) {
  const claimed = processedRefund(event);
  if (!claimed) return false;
  const provider = gateway || createSubscriptionGateway({
    keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET
  });
  const payment = await provider.payment(claimed.payment_id);
  verifyRefundPayment(claimed, payment);
  if (!/^order_[A-Za-z0-9]+$/.test(payment.order_id || '')) return false;

  const { data: recharge, error } = await db.from('ai_wallet_recharges')
    .select('id,provider_payment_id,total_paise,currency')
    .eq('provider_order_id', payment.order_id).in('status', ['order_created', 'paid']).maybeSingle();
  if (error) throw error;
  if (!recharge || (recharge.provider_payment_id && recharge.provider_payment_id !== payment.id)) return false;
  if (recharge.total_paise !== payment.amount || recharge.currency !== payment.currency) {
    throw new Error('wallet_refund_evidence_mismatch');
  }
  const refund = await provider.refund(payment.id, claimed.id);
  verifyProcessedRefund(claimed, refund);

  const { data: recorded, error: recordError } = await db.rpc('record_verified_wallet_refund', {
    p_recharge: recharge.id, p_order: payment.order_id, p_payment: payment.id, p_refund: refund.id,
    p_payment_amount: payment.amount, p_refund_amount: refund.amount, p_currency: refund.currency,
    p_cumulative_refunded: payment.amount_refunded
  });
  if (recordError) throw recordError;
  return recorded === 'recorded' || recorded === 'already_recorded';
}

module.exports = { markProcessedRefundForReview };
