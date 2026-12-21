const { verifyCapturedPayment } = require('./billingVerification.service');
const { creditOfferEnabled, getRegionalCreditRechargeVersion } = require('./creditBillingCatalog.service');

const orderId = /^order_[A-Za-z0-9]{1,80}$/;
const paymentId = /^pay_[A-Za-z0-9]{1,80}$/;
const rechargeId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const workspaceIdPattern = /^[A-Za-z0-9_-]{1,200}$/;

function isRecord(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function matchesId(pattern, value) {
  return typeof value === 'string' && value.trim() === value && pattern.test(value);
}

function readQuoteTerms(workspaceId, quote) {
  if (!isRecord(quote) || !matchesId(workspaceIdPattern, workspaceId) || workspaceId === 'teviq' ||
      quote.workspaceId !== workspaceId || !matchesId(orderId, quote.providerOrderId) ||
      !matchesId(rechargeId, quote.rechargeId) || !Number.isSafeInteger(quote.totalMinor) || quote.totalMinor <= 0) {
    throw new Error('invalid_regional_recharge_quote');
  }
  const price = getRegionalCreditRechargeVersion(quote.market, quote.priceVersion);
  if (!price || quote.currency !== price.currency) {
    throw new Error('invalid_regional_recharge_quote');
  }
  return {
    workspaceId, rechargeId: quote.rechargeId, providerOrderId: quote.providerOrderId,
    priceVersion: quote.priceVersion, currency: quote.currency, totalMinor: quote.totalMinor
  };
}

function matchesOrder(order, terms, attemptCount) {
  return isRecord(order) && order.entity === 'order' && order.id === terms.providerOrderId &&
    order.receipt === terms.rechargeId && order.currency === terms.currency && order.amount === terms.totalMinor &&
    order.status === 'paid' && order.amount_paid === terms.totalMinor && order.amount_due === 0 &&
    order.attempts === attemptCount && (order.partial_payment === undefined || order.partial_payment === false) &&
    isRecord(order.notes) && Object.hasOwn(order.notes, 'teviq_workspace_id') &&
    Object.hasOwn(order.notes, 'teviq_credit_price_version') && order.notes.teviq_workspace_id === terms.workspaceId &&
    order.notes.teviq_credit_price_version === terms.priceVersion;
}

function verifyAttempt(payment, expected, status) {
  const captured = status === 'captured';
  if (!isRecord(payment) || payment.entity !== 'payment' || !matchesId(paymentId, payment.id) ||
      payment.status !== status || payment.captured !== captured ||
      (payment.amount_captured !== undefined && payment.amount_captured !== (captured ? expected.amount_paise : 0)) ||
      payment.amount_refunded !== 0 || payment.refund_status !== null ||
      (payment.disputed !== undefined && payment.disputed !== false) ||
      payment.dispute_id != null || payment.dispute_status != null) {
    throw new Error('regional_recharge_payment_mismatch');
  }
  if (captured) return verifyCapturedPayment(expected, payment);
  if (payment.order_id !== expected.provider_order_id || payment.currency !== expected.currency ||
      payment.amount !== expected.amount_paise) throw new Error('regional_recharge_payment_mismatch');
  return null;
}

// Pass only server-built quote terms and independently fetched evidence.
// The immutable payable total comes from the quote and is never repriced here.
// Each adjustment list must be complete for this exact payment; an unfinished
// review or unavailable dispute evidence must prevent a posting decision.
// The eventual ledger write must recheck the same immutable quote and fences.
function verifyRegionalPrepaidRechargeCapture({ workspaceId, quote, order, orderPayments, payment, adjustments } = {}) {
  const terms = readQuoteTerms(workspaceId, quote);
  if (!Array.isArray(orderPayments) || !matchesOrder(order, terms, orderPayments.length)) {
    throw new Error('regional_recharge_order_mismatch');
  }

  const expected = { provider_order_id: terms.providerOrderId, amount_paise: terms.totalMinor, currency: terms.currency };
  const ids = new Set();
  let captured;
  for (const attempt of orderPayments) {
    const status = attempt?.status;
    if (status !== 'captured' && status !== 'failed') throw new Error('regional_recharge_payment_mismatch');
    const capture = verifyAttempt(attempt, expected, status);
    if (ids.has(attempt.id)) throw new Error('regional_recharge_payment_mismatch');
    ids.add(attempt.id);
    if (capture) {
      if (captured) throw new Error('regional_recharge_payment_mismatch');
      captured = capture;
    }
  }
  const independentlyVerified = verifyAttempt(payment, expected, 'captured');
  if (!captured || independentlyVerified.paymentId !== captured.paymentId) {
    throw new Error('regional_recharge_payment_mismatch');
  }

  if (!isRecord(adjustments) || adjustments.providerPaymentId !== payment.id ||
      adjustments.providerOrderId !== terms.providerOrderId || adjustments.currency !== terms.currency ||
      adjustments.refundsComplete !== true || adjustments.disputesComplete !== true ||
      !Array.isArray(adjustments.refunds) || adjustments.refunds.length ||
      !Array.isArray(adjustments.disputes) || adjustments.disputes.length) {
    throw new Error('regional_recharge_adjustment_review_required');
  }

  return Object.freeze({ ...terms, providerPaymentId: independentlyVerified.paymentId });
}

// Call with a persisted server quote and the Razorpay Test Mode billing gateway.
// Read-only evidence cannot fence a concurrent refund or dispute at posting time.
async function readRegionalPrepaidRechargeCapture({ workspaceId, quote, gateway, signedReceipt } = {}) {
  const terms = readQuoteTerms(workspaceId, quote);
  if (!/^rzp_test_/.test(gateway?.keyId || '')) throw new Error('billing_test_credentials_required');

  const [order, orderPayments] = await Promise.all([
    gateway.order(terms.providerOrderId),
    gateway.paymentsForOrder(terms.providerOrderId)
  ]);
  if (!Array.isArray(orderPayments) || !matchesOrder(order, terms, orderPayments.length)) {
    throw new Error('regional_recharge_order_mismatch');
  }

  const captures = orderPayments.filter(attempt => attempt?.status === 'captured');
  if (captures.length !== 1) throw new Error('regional_recharge_payment_mismatch');
  const capture = captures[0];
  if (signedReceipt && (capture.id !== signedReceipt.providerPaymentId ||
      capture.created_at !== signedReceipt.paymentCreatedEpoch)) {
    throw new Error('regional_recharge_payment_mismatch');
  }
  verifyAttempt(capture, {
    provider_order_id: terms.providerOrderId, amount_paise: terms.totalMinor, currency: terms.currency
  }, 'captured');

  const [refunds, disputes] = await Promise.all([
    gateway.refundsForPayment(capture.id),
    gateway.disputesForPayment(capture.id)
  ]);
  const payment = await gateway.payment(capture.id);
  if (signedReceipt && payment?.created_at !== signedReceipt.paymentCreatedEpoch) {
    throw new Error('regional_recharge_payment_mismatch');
  }
  return verifyRegionalPrepaidRechargeCapture({
    workspaceId, quote, order, orderPayments, payment,
    adjustments: {
      providerPaymentId: capture.id, providerOrderId: terms.providerOrderId,
      currency: terms.currency, refundsComplete: true, disputesComplete: true, refunds, disputes
    }
  });
}

// The quote comes from trusted order storage. The RPC independently rechecks it,
// requires an authenticated capture receipt and serializes with known adjustments.
async function postRegionalPrepaidRechargeCapture({ workspaceId, quote }, { db, gateway, env = process.env }) {
  if (!creditOfferEnabled(env) || env.BILLING_TEST_ENABLED !== 'true' ||
      env.REGIONAL_PREPAID_POSTING_TEST_ENABLED !== 'true' || env.REGIONAL_PREPAID_POSTING_TEST_BRAND !== workspaceId ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_prepaid_posting_unavailable');
  }
  const capture = await readRegionalPrepaidRechargeCapture({ workspaceId, quote, gateway });
  const result = await db.rpc('post_verified_regional_prepaid_capture', {
    p_id: capture.rechargeId, p_brand: capture.workspaceId,
    p_order: capture.providerOrderId, p_payment: capture.providerPaymentId,
    p_price_version: capture.priceVersion, p_currency: capture.currency, p_total_minor: capture.totalMinor
  });
  if (result.error || !['posted', 'already_posted', 'capture_mismatch', 'capture_receipt_required',
    'adjustment_review_required', 'capture_timing_review_required', 'payment_conflict'].includes(result.data)) {
    throw new Error('regional_prepaid_posting_unconfirmed');
  }
  return result.data;
}

module.exports = {
  verifyRegionalPrepaidRechargeCapture, readRegionalPrepaidRechargeCapture, postRegionalPrepaidRechargeCapture
};
