function processedRefund(event) {
  const claimed = event?.payload?.refund?.entity;
  if (event?.event !== 'refund.processed' || claimed?.status !== 'processed') return null;
  if (!/^pay_[A-Za-z0-9]+$/.test(claimed.payment_id || '')) throw new Error('invalid_refund_payment');
  if (!/^rfnd_[A-Za-z0-9]+$/.test(claimed.id || '')) throw new Error('invalid_refund_identity');
  return claimed;
}

function verifyRefundPayment(claimed, payment) {
  if (payment?.id !== claimed.payment_id || !['captured', 'refunded'].includes(payment.status) ||
      !Number.isSafeInteger(payment.amount) || !Number.isSafeInteger(claimed.amount) || claimed.amount <= 0 ||
      !Number.isSafeInteger(payment.amount_refunded) || payment.amount_refunded < claimed.amount ||
      payment.amount_refunded > payment.amount || payment.currency !== claimed.currency) {
    throw new Error('refund_payment_evidence_mismatch');
  }
}

function verifyProcessedRefund(claimed, refund) {
  if (refund?.id !== claimed.id || refund.payment_id !== claimed.payment_id || refund.status !== 'processed' ||
      refund.amount !== claimed.amount || refund.currency !== claimed.currency) {
    throw new Error('processed_refund_evidence_mismatch');
  }
}

module.exports = { processedRefund, verifyRefundPayment, verifyProcessedRefund };
