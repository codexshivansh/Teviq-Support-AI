const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { result } = require('./subscriptionBilling.service');

async function recordProcessedRefund(event, db, gateway) {
  const claimed = event?.payload?.refund?.entity;
  if (event?.event !== 'refund.processed' || claimed?.status !== 'processed') return false;
  if (!/^pay_[A-Za-z0-9]+$/.test(claimed.payment_id || '')) throw new Error('invalid_refund_payment');

  const ledgerPayment = await result(db.from('billing_subscription_payments')
    .select('invoice_id,amount_paise').eq('payment_id', claimed.payment_id).maybeSingle());
  if (!ledgerPayment) return false;
  if (!/^rfnd_[A-Za-z0-9]+$/.test(claimed.id || '')) throw new Error('invalid_refund_identity');

  const provider = gateway || createSubscriptionGateway({
    keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET
  });
  const [refund, payment] = await Promise.all([
    provider.refund(claimed.payment_id, claimed.id),
    provider.payment(claimed.payment_id)
  ]);
  if (refund?.id !== claimed.id || refund.payment_id !== claimed.payment_id ||
      refund.status !== 'processed' || !Number.isSafeInteger(refund.amount) ||
      refund.amount <= 0 || refund.amount !== claimed.amount ||
      refund.currency !== claimed.currency ||
      payment?.id !== claimed.payment_id || payment.invoice_id !== ledgerPayment.invoice_id ||
      payment.amount !== ledgerPayment.amount_paise || payment.currency !== refund.currency ||
      !['captured', 'refunded'].includes(payment.status) ||
      !Number.isSafeInteger(payment.amount_refunded) ||
      payment.amount_refunded < refund.amount || payment.amount_refunded > payment.amount) {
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
