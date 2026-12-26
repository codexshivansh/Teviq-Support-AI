const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { inrRechargePriceVersion, isScopedInrPrepaidTarget, scopedInrPackageVersion, matchesScopedInrAmount,
  matchesScopedInrQuote, regionalPrepaidCaptureWebhookConfig } = require('./regionalPrepaidScope.service');
const { isRegionalOperatorPostingTarget } = require('./regionalRechargeReconciliation.service');

const orderId = /^order_[A-Za-z0-9]{1,80}$/;
const quoteId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function isRegionalPrepaidQuoteTarget(brandId, env = process.env) {
  return typeof brandId === 'string' && brandId.length > 0 && brandId !== 'teviq' && creditOfferEnabled(env) &&
    (env.BILLING_TEST_ENABLED === 'true' || isScopedInrPrepaidTarget(brandId, env)) &&
    env.REGIONAL_PREPAID_QUOTE_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_QUOTE_TEST_BRAND === brandId;
}

function matchesUnpaidRegionalPrepaidOrder(order, { brandId, quote, providerOrderId, claimedEpoch = 0 }) {
  return order?.entity === 'order' && order.id === providerOrderId && order.receipt === quote.quoteId &&
    order.currency === quote.currency && order.amount === quote.totalMinor && order.amount_due === quote.totalMinor &&
    order.status === 'created' && order.amount_paid === 0 && order.attempts === 0 &&
    (order.partial_payment === undefined || order.partial_payment === false) &&
    (order.checkout?.partial_payment === undefined || order.checkout.partial_payment === false) &&
    Number.isSafeInteger(order.created_at) && order.created_at > 0 && order.created_at >= claimedEpoch &&
    order.notes?.teviq_workspace_id === brandId && order.notes?.teviq_credit_price_version === quote.priceVersion;
}

// Call with authenticated owner context and an accepted quote. This service only
// reads Razorpay Test Mode and persists an exact, unpaid order association.
async function bindRegionalPrepaidOrder({ brandId, userId, quote, providerOrderId, claimedEpoch = 0 }, { db, gateway, env = process.env }) {
  if (!isRegionalPrepaidQuoteTarget(brandId, env) || env.REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED !== 'true' ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_prepaid_order_binding_unavailable');
  }
  if (!quoteId.test(quote?.quoteId || '') || !orderId.test(providerOrderId || '') ||
      !Number.isSafeInteger(quote.totalMinor) || quote.totalMinor <= 0 ||
      (isScopedInrPrepaidTarget(brandId, env) && !matchesScopedInrQuote(quote, env)) ||
      !['INR', 'USD'].includes(quote.currency) || typeof quote.priceVersion !== 'string') {
    throw new Error('invalid_regional_prepaid_order_binding');
  }

  const order = await gateway.order(providerOrderId);
  if (!matchesUnpaidRegionalPrepaidOrder(order, { brandId, quote, providerOrderId, claimedEpoch })) {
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

function isRegionalPrepaidOrderCreationTarget(brandId, env = process.env) {
  return isRegionalPrepaidQuoteTarget(brandId, env) &&
    env.REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED === 'true';
}

// Only the transaction that won the durable claim can dispatch a POST. After
// any ambiguous outcome all subsequent calls read by the exact quote receipt.
async function prepareRegionalPrepaidOrder({ brandId, userId, requestId }, { db, gateway, env = process.env }) {
  if (!isRegionalPrepaidOrderCreationTarget(brandId, env) ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID ||
      !quoteId.test(requestId || '')) throw new Error('regional_prepaid_order_creation_unavailable');

  const { data: claim, error } = await db.rpc('claim_regional_prepaid_provider_order', {
    p_brand: brandId, p_actor: userId, p_id: requestId, p_test_key_id: gateway.keyId
  });
  if (error) throw new Error('regional_prepaid_order_claim_unconfirmed');
  if (['already_bound', 'consent_required', 'quote_unavailable', 'provider_review_required', 'earlier_order_unresolved'].includes(claim?.status)) {
    return claim.status;
  }
  if (!['claimed', 'recover'].includes(claim?.status) || claim.quote?.quoteId !== requestId ||
      !Number.isSafeInteger(claim.claimedEpoch) || claim.claimedEpoch <= 0) {
    throw new Error('regional_prepaid_order_claim_unconfirmed');
  }
  const quote = claim.quote;
  if (isScopedInrPrepaidTarget(brandId, env) && !matchesScopedInrQuote(quote, env)) return 'quote_unavailable';
  let observedOrder;
  try {
    if (claim.status === 'claimed') {
      if (!(Date.parse(claim.dispatchBefore) > Date.now())) return 'order_recovery_pending';
      observedOrder = await gateway.createRegionalPrepaidOrder({
        workspaceId: brandId, quoteId: requestId, currency: quote.currency,
        totalMinor: quote.totalMinor, priceVersion: quote.priceVersion
      });
    } else {
      const matches = await gateway.findOrdersByReceipt(requestId);
      if (!matches.length) return 'order_recovery_pending';
      if (matches.length !== 1 || matches[0]?.receipt !== requestId) return 'provider_order_conflict';
      observedOrder = matches[0];
    }
    if (!orderId.test(observedOrder?.id || '')) return 'order_recovery_pending';
    return await bindRegionalPrepaidOrder({
      brandId, userId, quote, providerOrderId: observedOrder.id, claimedEpoch: claim.claimedEpoch
    }, { db, gateway, env });
  } catch {
    return 'order_recovery_pending';
  }
}

function isRegionalPrepaidCheckoutTarget(brandId, env = process.env) {
  return isRegionalPrepaidOrderCreationTarget(brandId, env) && env.REGIONAL_PREPAID_CHECKOUT_ELIGIBILITY_TEST_ENABLED === 'true';
}

async function readRegionalPrepaidCheckout({ brandId, userId, requestId }, { db, gateway, env = process.env }) {
  if (!isRegionalPrepaidCheckoutTarget(brandId, env) ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID ||
      !quoteId.test(requestId || '')) return null;
  async function eligibility() {
    const { data, error } = await db.rpc('read_eligible_regional_prepaid_checkout', {
      p_brand: brandId, p_actor: userId, p_quote: requestId, p_test_key_id: gateway.keyId
    });
    if (error) throw new Error('regional_prepaid_eligibility_unavailable');
    return data;
  }
  const initial = await eligibility();
  if (initial?.quoteId !== requestId || !orderId.test(initial.providerOrderId || '')) return null;

  const order = await gateway.order(initial.providerOrderId);
  const current = await eligibility();
  if (current?.quoteId !== requestId || current.providerOrderId !== initial.providerOrderId ||
      !['paid','grace'].includes(current.accessMode) || !(Date.parse(current.checkoutBefore) > Date.now()) ||
      !matchesUnpaidRegionalPrepaidOrder(order, { brandId, quote: current, providerOrderId: current.providerOrderId })) return null;
  if (isScopedInrPrepaidTarget(brandId, env) &&
      (current.priceVersion !== inrRechargePriceVersion || !matchesScopedInrAmount(current.currency, current.totalMinor))) return null;
  return current;
}

function isRegionalPrepaidCheckoutWindowTarget(brandId, env = process.env) {
  return isRegionalPrepaidCheckoutTarget(brandId, env) && env.REGIONAL_PREPAID_CHECKOUT_WINDOW_TEST_ENABLED === 'true';
}

function scopedInrPrepaidCheckoutCapability(brandId, env = process.env) {
  const packageVersion = scopedInrPackageVersion(env);
  const capture = regionalPrepaidCaptureWebhookConfig(env);
  if (!packageVersion || !isScopedInrPrepaidTarget(brandId, env) ||
      env.REGIONAL_INR_PREPAID_CHECKOUT_TEST_ENABLED !== 'true' ||
      !isRegionalPrepaidCheckoutWindowTarget(brandId, env) ||
      !capture?.scopedInr || capture.brand !== brandId || !isRegionalOperatorPostingTarget(brandId, env)) return null;
  return { packageVersion, checkoutAvailable: true };
}

async function authorizeRegionalPrepaidCheckout(input, { db, gateway, env = process.env }) {
  if (!isRegionalPrepaidCheckoutWindowTarget(input.brandId, env)) return null;
  const scopedInr = isScopedInrPrepaidTarget(input.brandId, env);
  if (scopedInr && !scopedInrPrepaidCheckoutCapability(input.brandId, env)) return null;
  const checkout = await readRegionalPrepaidCheckout(input, { db, gateway, env });
  if (!checkout) return null;
  const { data, error } = await db.rpc('authorize_regional_prepaid_checkout', {
    p_brand: input.brandId, p_actor: input.userId, p_quote: input.requestId,
    p_test_key_id: gateway.keyId, p_verified_order: checkout.providerOrderId
  });
  if (error) throw new Error('regional_prepaid_checkout_window_unavailable');
  if (!data || !scopedInr) return data;
  if (!scopedInrPrepaidCheckoutCapability(input.brandId, env)) return null;

  // The RPC rechecks this exact provider order under the workspace lock and
  // never extends an existing window. Return only its confirmed deadline.
  const deadline = Date.parse(data.checkoutBefore);
  if (data.accessMode !== checkout.accessMode || !(deadline > Date.now()) ||
      deadline > Date.parse(checkout.checkoutBefore)) return null;
  return {
    accessMode: data.accessMode, checkoutBefore: data.checkoutBefore, checkoutAvailable: true,
    orderId: checkout.providerOrderId, amountMinor: checkout.totalMinor, currency: checkout.currency,
    publicKeyId: gateway.keyId
  };
}

module.exports = {
  isRegionalPrepaidQuoteTarget, bindRegionalPrepaidOrder, isRegionalPrepaidOrderCreationTarget, prepareRegionalPrepaidOrder,
  isRegionalPrepaidCheckoutTarget, readRegionalPrepaidCheckout, isRegionalPrepaidCheckoutWindowTarget, scopedInrPrepaidCheckoutCapability, authorizeRegionalPrepaidCheckout
};
