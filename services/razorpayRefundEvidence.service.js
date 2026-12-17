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

async function fetchRefundsForPayment(request, paymentId) {
  if (!/^pay_[A-Za-z0-9]+$/.test(paymentId || '')) throw new Error('invalid_payment_id');
  const refunds = [];
  const ids = new Set();
  for (let skip = 0; skip <= 500; skip += 100) {
    const page = await request(`payments/${paymentId}/refunds?count=100&skip=${skip}`);
    if (page?.entity !== 'collection' || !Array.isArray(page.items) || page.count !== page.items.length ||
        page.items.length > 100 || refunds.length + page.items.length > 500) {
      throw new Error('incomplete_refund_evidence');
    }
    for (const refund of page.items) {
      if (!/^rfnd_[A-Za-z0-9]+$/.test(refund?.id || '') || refund.payment_id !== paymentId || ids.has(refund.id)) {
        throw new Error('incomplete_refund_evidence');
      }
      ids.add(refund.id);
      refunds.push(refund);
    }
    if (page.items.length < 100) return refunds;
  }
  throw new Error('incomplete_refund_evidence');
}

function fullProcessedRefundArgs(refunds, payment) {
  const processed = refunds.filter(refund => refund.status === 'processed');
  if (refunds.some(refund => !['processed', 'failed'].includes(refund.status)) ||
      processed.some(refund => refund.payment_id !== payment.id || refund.currency !== payment.currency ||
        !Number.isSafeInteger(refund.amount) || refund.amount <= 0 || refund.amount > payment.amount) ||
      processed.reduce((sum, refund) => sum + refund.amount, 0) !== payment.amount) {
    return null;
  }
  return {
    p_refund_ids: processed.map(refund => refund.id),
    p_refund_paise: processed.map(refund => refund.amount)
  };
}

module.exports = { processedRefund, verifyRefundPayment, verifyProcessedRefund, fetchRefundsForPayment,
  fullProcessedRefundArgs };
