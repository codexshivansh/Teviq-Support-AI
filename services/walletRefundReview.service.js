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

  const { error: updateError } = await db.from('ai_wallet_recharges')
    .update({ review_required: true, review_reason: 'processed_refund_webhook', updated_at: new Date().toISOString() })
    .eq('id', recharge.id).eq('provider_order_id', payment.order_id).eq('review_required', false)
    .in('status', ['order_created', 'paid']).or(`provider_payment_id.is.null,provider_payment_id.eq.${payment.id}`);
  if (updateError) throw updateError;
  return true;
}

module.exports = { markProcessedRefundForReview };
