const STAGING_SUPABASE = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const PAYMENT_STATES = new Set(['created', 'authorized', 'captured', 'refunded', 'failed']);

function enabled(env = process.env) {
  return env.NODE_ENV === 'staging' && env.BILLING_TEST_ENABLED === 'true' &&
    env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED === 'true' &&
    env.SUPABASE_URL?.replace(/\/$/, '') === STAGING_SUPABASE && Boolean(env.SUPABASE_SERVICE_ROLE_KEY) &&
    /^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') && Boolean(env.RAZORPAY_KEY_SECRET);
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

async function verifyMandatePayment(payment, consent, gateway) {
  if (!consent?.verified_at || !consent.provider_customer_id || !consent.provider_token_id ||
      payment.method !== 'upi' || payment.token_id !== consent.provider_token_id ||
      (payment.customer_id != null && payment.customer_id !== consent.provider_customer_id)) {
    throw new Error('wallet_auto_topup_capture_evidence_mismatch');
  }
  if (payment.customer_id == null) {
    const tokens = await gateway.customerTokens(consent.provider_customer_id);
    const matches = tokens.filter(token => token?.id === consent.provider_token_id);
    if (matches.length !== 1 || matches[0].method !== 'upi') {
      throw new Error('wallet_auto_topup_capture_evidence_mismatch');
    }
  }
}

async function closeUncreditedRefund({ reservation, order, payments, consent, expectedPaymentId, dispatchedAt,
  db, gateway, recoverRefundEvidence }) {
  const [attempt] = payments;
  const total = Number(reservation.total_paise);
  if (reservation.completed_at || order.status !== 'paid' || order.amount_paid !== total || order.amount_due !== 0 ||
      order.attempts !== 1 || payments.length !== 1 || attempt.status !== 'refunded' ||
      attempt.amount !== total || attempt.currency !== reservation.currency || attempt.amount_refunded !== total ||
      (expectedPaymentId && expectedPaymentId !== attempt.id)) {
    throw new Error('wallet_auto_topup_refund_requires_review');
  }

  const payment = await gateway.payment(attempt.id);
  if (payment?.id !== attempt.id || payment.order_id !== order.id || payment.status !== 'refunded' ||
      payment.refund_status !== 'full' || payment.amount !== total || payment.amount_refunded !== total ||
      payment.currency !== reservation.currency || !Number.isSafeInteger(payment.created_at) ||
      payment.created_at < dispatchedAt) {
    throw new Error('wallet_auto_topup_refund_requires_review');
  }
  await verifyMandatePayment(payment, consent, gateway);
  const evidence = {
    p_id: reservation.id, p_brand: reservation.brand_id, p_order: order.id,
    p_payment: payment.id, p_total: total, p_currency: reservation.currency
  };
  let state = await result(db.rpc('close_verified_uncredited_wallet_auto_topup_refund', evidence));
  if (recoverRefundEvidence && ['incomplete_processed_refunds', 'review_required'].includes(state)) {
    const refunds = await gateway.refundsForPayment(payment.id);
    const processed = refunds.filter(refund => refund.status === 'processed');
    if (refunds.some(refund => !['processed', 'failed'].includes(refund.status)) ||
        processed.some(refund => refund.currency !== payment.currency || !Number.isSafeInteger(refund.amount) ||
          refund.amount <= 0 || refund.amount > total) || processed.reduce((sum, refund) => sum + refund.amount, 0) !== total) {
      throw new Error('wallet_auto_topup_refund_requires_review');
    }
    state = await result(db.rpc('recover_uncredited_wallet_auto_topup_refund', {
      ...evidence, p_refund_ids: processed.map(refund => refund.id), p_refund_paise: processed.map(refund => refund.amount)
    }));
  }
  if (!['closed', 'already_closed'].includes(state)) throw new Error('wallet_auto_topup_refund_requires_review');
  return 'closed_refunded';
}

// Re-read all payment attempts before settling. An order remains 'paid' at
// Razorpay after a refund, so order status alone cannot verify the credit.
async function reconcile(providerOrderId, expectedPaymentId, { db, gateway, recoverRefundEvidence = false }) {
  if (typeof providerOrderId !== 'string' || !ORDER_ID.test(providerOrderId) ||
      (expectedPaymentId != null && (typeof expectedPaymentId !== 'string' || !PAYMENT_ID.test(expectedPaymentId)))) {
    throw new Error('wallet_auto_topup_invalid_provider_identity');
  }

  const reservation = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,brand_id,consent_id,currency,total_paise,dispatch_claimed_at,provider_payment_id,completed_at,uncredited_refund_payment_id')
    .eq('provider_order_id', providerOrderId).maybeSingle());
  if (!reservation) return 'unmatched';
  if (reservation.uncredited_refund_payment_id) {
    if (expectedPaymentId && expectedPaymentId !== reservation.uncredited_refund_payment_id) {
      throw new Error('wallet_auto_topup_capture_evidence_mismatch');
    }
    return 'closed_refunded';
  }

  const dispatchedAt = Math.floor(Date.parse(reservation.dispatch_claimed_at) / 1000);
  if (!Number.isSafeInteger(dispatchedAt) || dispatchedAt <= 0) {
    throw new Error('wallet_auto_topup_dispatch_unverified');
  }

  const [consent, order, payments] = await Promise.all([
    result(db.from('ai_wallet_auto_topup_consents').select('provider_customer_id,provider_token_id,verified_at')
      .eq('id', reservation.consent_id).eq('brand_id', reservation.brand_id).eq('currency', reservation.currency)
      .single()),
    gateway.order(providerOrderId),
    gateway.paymentsForOrder(providerOrderId)
  ]);
  const total = Number(reservation.total_paise);
  const receipt = 'wa_' + reservation.id.replaceAll('-', '');
  if (!Number.isSafeInteger(total) || total <= 0 || order?.id !== providerOrderId ||
      order.receipt !== receipt || order.amount !== total || order.currency !== reservation.currency ||
      !['created', 'attempted', 'paid'].includes(order.status)) {
    throw new Error('wallet_auto_topup_order_evidence_mismatch');
  }

  const ids = new Set(payments.map(payment => payment?.id));
  if (ids.size !== payments.length || payments.some(payment => !PAYMENT_ID.test(payment?.id || '') ||
      payment.order_id !== providerOrderId || !PAYMENT_STATES.has(payment.status))) {
    throw new Error('wallet_auto_topup_incomplete_payment_evidence');
  }
  if (payments.some(payment => payment.status === 'refunded' || payment.amount_refunded > 0)) {
    return closeUncreditedRefund({ reservation, order, payments, consent, expectedPaymentId, dispatchedAt, db, gateway, recoverRefundEvidence });
  }
  const captures = payments.filter(payment => payment.status === 'captured');
  if (captures.length > 1) throw new Error('wallet_auto_topup_duplicate_capture');
  if (order.attempts !== payments.length || order.status !== 'paid' || captures.length === 0 ||
      payments.some(payment => payment.status === 'created' || payment.status === 'authorized')) {
    return 'pending';
  }

  const capture = captures[0];
  if (order.amount_paid !== total || order.amount_due !== 0 ||
      capture.amount !== total || capture.currency !== reservation.currency || capture.amount_refunded !== 0 ||
      (reservation.provider_payment_id && reservation.provider_payment_id !== capture.id) ||
      (expectedPaymentId && expectedPaymentId !== capture.id)) {
    throw new Error('wallet_auto_topup_capture_evidence_mismatch');
  }

  // The individual payment must identify the token. Some Razorpay responses
  // omit the customer, so require independent customer-scoped token evidence in that case.
  const payment = await gateway.payment(capture.id);
  if (payment?.id !== capture.id || payment.order_id !== providerOrderId || payment.status !== 'captured' ||
      payment.captured !== true || payment.amount !== total || payment.currency !== reservation.currency ||
      payment.amount_refunded !== 0 || payment.refund_status !== null ||
      !Number.isSafeInteger(payment.created_at) || payment.created_at < dispatchedAt) {
    throw new Error('wallet_auto_topup_capture_evidence_mismatch');
  }
  await verifyMandatePayment(payment, consent, gateway);

  const state = await result(db.rpc('post_verified_wallet_auto_topup_capture', {
    p_id: reservation.id, p_brand: reservation.brand_id, p_order: order.id,
    p_payment: payment.id, p_total: payment.amount, p_currency: payment.currency
  }));
  if (state !== 'posted' && state !== 'already_posted') throw new Error('wallet_auto_topup_post_failed');
  return state;
}

module.exports = { enabled, reconcile };
