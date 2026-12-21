const { creditOfferEnabled } = require('./creditBillingCatalog.service');

const orderId = /^order_[A-Za-z0-9]{1,80}$/;
const quoteId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function isRegionalPrepaidQuoteTarget(brandId, env = process.env) {
  return typeof brandId === 'string' && brandId.length > 0 && brandId !== 'teviq' && creditOfferEnabled(env) &&
    env.BILLING_TEST_ENABLED === 'true' && env.REGIONAL_PREPAID_QUOTE_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_QUOTE_TEST_BRAND === brandId;
}

// Call with authenticated owner context and an accepted quote. This service only
// reads Razorpay Test Mode and persists an exact, unpaid order association.
async function bindRegionalPrepaidOrder({ brandId, userId, quote, providerOrderId }, { db, gateway, env = process.env }) {
  if (!isRegionalPrepaidQuoteTarget(brandId, env) || env.REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED !== 'true' ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_prepaid_order_binding_unavailable');
  }
  if (!quoteId.test(quote?.quoteId || '') || !orderId.test(providerOrderId || '') ||
      !Number.isSafeInteger(quote.totalMinor) || quote.totalMinor <= 0 ||
      !['INR', 'USD'].includes(quote.currency) || typeof quote.priceVersion !== 'string') {
    throw new Error('invalid_regional_prepaid_order_binding');
  }

  const order = await gateway.order(providerOrderId);
  if (order?.entity !== 'order' || order.id !== providerOrderId || order.receipt !== quote.quoteId ||
      order.currency !== quote.currency || order.amount !== quote.totalMinor || order.amount_due !== quote.totalMinor ||
      order.status !== 'created' || order.amount_paid !== 0 || order.attempts !== 0 ||
      (order.partial_payment !== undefined && order.partial_payment !== false) ||
      (order.checkout?.partial_payment !== undefined && order.checkout.partial_payment !== false) ||
      !Number.isSafeInteger(order.created_at) || order.created_at <= 0 ||
      order.notes?.teviq_workspace_id !== brandId || order.notes?.teviq_credit_price_version !== quote.priceVersion) {
    return 'provider_order_mismatch';
  }
  const { data, error } = await db.rpc('bind_reviewed_regional_prepaid_order', {
    p_brand: brandId, p_actor: userId, p_id: quote.quoteId, p_provider_order: providerOrderId, p_currency: quote.currency,
    p_price_version: quote.priceVersion, p_total_minor: quote.totalMinor, p_created_epoch: order.created_at
  });
  if (error || !['bound', 'already_bound', 'quote_unavailable', 'consent_required', 'provider_review_required',
    'provider_order_mismatch', 'provider_order_conflict'].includes(data)) {
    throw new Error('regional_prepaid_order_binding_unconfirmed');
  }
  return data;
}

module.exports = { isRegionalPrepaidQuoteTarget, bindRegionalPrepaidOrder };
