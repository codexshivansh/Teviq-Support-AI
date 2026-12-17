const { randomUUID } = require('node:crypto');
const billing = require('./subscriptionBilling.service');
const mandate = require('./paidUpgradeMandate.service');
const { plans } = require('./billingCatalog.service');
const { projectedIncludedUsage } = require('./planChangeQuote.service');
const { stagingEnabled } = require('./paidUpgradeRecoveryWorker.service');

const CONSENT = 'paid-upgrade-v1';
const PAYMENT_CONSENT = 'paid-upgrade-payment-v1';
// A full authorization window, the provider's payment window, and time to
// verify closure and resume the old mandate before its next scheduled debit.
const MINIMUM_RUNWAY_MS = (10 + 16 + 20) * 60_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function checkoutAllowed(brandId) {
  const configured = process.env.BILLING_TEST_PAID_UPGRADE_CHECKOUT_BRAND_ID;
  return Boolean(configured && configured === brandId && stagingEnabled(process.env));
}

function taxPolicy() {
  const version = process.env.BILLING_TEST_PAID_UPGRADE_TAX_POLICY_VERSION;
  const rate = process.env.BILLING_TEST_PAID_UPGRADE_TAX_BPS;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(version || '') ||
      !/^\d{1,5}$/.test(rate || '') || Number(rate) > 10_000) return null;
  return { version, basisPoints: Number(rate) };
}

function pricingAvailable() {
  return taxPolicy() !== null && process.env.AI_WALLET_FOUNDATION_ENABLED === 'true' &&
    process.env.AI_FUNDED_USAGE_ENABLED === 'true';
}

function problem(code, statusCode = 409) {
  return Object.assign(new Error(code), { statusCode });
}

function checkoutDependencies(brandId) {
  if (!checkoutAllowed(brandId)) throw problem('paid_upgrade_unavailable', 404);
  const dependencies = billing.dependencies();
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(dependencies.gateway.keyId || '')) {
    throw problem('paid_upgrade_unavailable', 503);
  }
  return dependencies;
}

function quoteView(quote) {
  const current = plans.find(plan => plan.id === quote.current_plan_version);
  const target = plans.find(plan => plan.id === quote.target_plan_version);
  if (!current || !target) throw problem('paid_upgrade_catalog_changed');
  return {
    id: quote.id,
    currentPlan: current.name,
    targetPlan: target.name,
    targetPlanId: target.id,
    addedFeatures: target.features.filter(feature => !current.features.includes(feature)),
    subtotalPaise: quote.subtotal_paise,
    taxPaise: quote.tax_paise,
    taxBasisPoints: quote.tax_basis_points,
    totalPaise: quote.total_paise,
    currency: quote.currency,
    includedTokenIncrement: String(quote.included_token_increment),
    nextMonthlyPaise: quote.target_amount_paise,
    renewalAt: quote.period_end,
    expiresAt: quote.expires_at,
    consentVersion: CONSENT,
    paymentConsentVersion: PAYMENT_CONSENT
  };
}

function intentView(quote, intent, subscription) {
  const applied = Boolean(intent.applied_at);
  const closed = Boolean(intent.closed_unstarted_at || intent.closed_aborted_at);
  const subscriptionReview = subscription.review_required || subscription.renewal_charge_review_required ||
    subscription.subscription_refund_review_required;
  const pendingReview = (!closed && !applied && subscriptionReview) || intent.proration_financial_review_at || intent.proration_partial_review_at ||
    intent.paid_handoff_hold_at || intent.recovery_review_at;
  let stage = 'authorize';
  if (pendingReview) stage = 'review';
  else if (applied) stage = 'applied';
  else if (closed) stage = 'closed';
  else if (intent.proration_outcome === 'captured') stage = 'applying';
  else if (intent.abort_requested_at || subscription.cancel_requested_at) stage = 'closing';
  else if (intent.proration_claimed_at) {
    stage = intent.proration_outcome || Date.parse(intent.proration_expires_at) <= Date.now()
      ? 'checking_payment' : 'checkout';
  } else if (Date.parse(quote.expires_at) <= Date.now()) stage = 'closing';
  else if (intent.mandate_authorization_verified_at) stage = 'payment';
  return { quote: quoteView(quote), stage, applied, paymentExpiresAt: intent.proration_expires_at || null };
}

async function ownedSubscription({ brandId, userId }, db) {
  const record = await billing.result(db.from('billing_subscriptions').select('*')
    .eq('brand_id', brandId).eq('owner_user_id', userId).maybeSingle());
  if (!record) throw problem('paid_upgrade_not_found', 404);
  return record;
}

async function readQuote(owner, db, subscription) {
  if (!UUID.test(owner.quoteId || '')) throw problem('invalid_upgrade_quote', 400);
  const quote = await billing.result(db.from('billing_paid_upgrade_quotes').select('*')
    .eq('subscription_id', subscription.id).eq('owner_user_id', owner.userId)
    .eq('id', owner.quoteId).maybeSingle());
  if (!quote) throw problem('paid_upgrade_not_found', 404);
  return quote;
}

async function readIntent(db, subscription, quoteId) {
  let query = db.from('billing_paid_upgrade_intents').select('*').eq('subscription_id', subscription.id);
  query = quoteId ? query.eq('quote_id', quoteId) : query.order('confirmed_at', { ascending: false }).limit(1);
  return billing.result(query.maybeSingle());
}

async function activeStatus(owner) {
  if (!checkoutAllowed(owner.brandId)) return { available: false, upgrade: null };
  const { db } = checkoutDependencies(owner.brandId);
  const subscription = await ownedSubscription(owner, db);
  const intent = await readIntent(db, subscription);
  if (!intent) return { available: pricingAvailable(), upgrade: null };
  const quote = await readQuote({ ...owner, quoteId: intent.quote_id }, db, subscription);
  return { available: pricingAvailable(), upgrade: intentView(quote, intent, subscription) };
}

async function issueQuote(owner, targetPlanId) {
  const { db } = checkoutDependencies(owner.brandId);
  const subscription = await ownedSubscription(owner, db);
  const terms = taxPolicy();
  if (!terms || !pricingAvailable()) throw problem('paid_upgrade_pricing_unavailable', 503);
  if (Date.parse(subscription.paid_until) - Date.now() < MINIMUM_RUNWAY_MS) {
    throw problem('paid_upgrade_payment_window_unavailable');
  }
  const target = plans.find(plan => plan.id === targetPlanId);
  if (!target || target.amount_paise <= subscription.amount_paise) throw problem('invalid_upgrade_target', 400);
  const existing = await readIntent(db, subscription);
  if (existing && !existing.applied_at && !existing.closed_unstarted_at && !existing.closed_aborted_at) {
    throw problem('paid_upgrade_already_in_progress');
  }
  const quote = await billing.result(db.rpc('record_paid_upgrade_quote', {
    p_id: randomUUID(), p_brand: owner.brandId, p_owner: owner.userId, p_target_plan: target.id,
    p_target_amount: target.amount_paise, p_currency: target.currency,
    p_tax_policy_version: terms.version, p_tax_basis_points: terms.basisPoints
  }));
  if (quote.total_paise < 100) throw problem('paid_upgrade_payment_window_unavailable');
  const usage = await projectedIncludedUsage(db, subscription, {
    payment_id: quote.source_payment_id, period_start: quote.period_start, period_end: quote.period_end
  }, Number(quote.included_token_increment));
  if (!usage) throw problem('paid_upgrade_usage_unavailable');
  return { quote: quoteView(quote), usage };
}

function consentMatches(input, quote, version) {
  return input?.consentVersion === version && Number.isSafeInteger(input.totalPaise) &&
    input.totalPaise === quote.total_paise && input.currency === quote.currency;
}

async function confirm(owner, input) {
  const dependencies = checkoutDependencies(owner.brandId);
  const { db, gateway } = dependencies;
  const subscription = await ownedSubscription(owner, db);
  const quote = await readQuote(owner, db, subscription);
  if (!consentMatches(input, quote, CONSENT)) throw problem('paid_upgrade_consent_mismatch', 400);
  const existing = await readIntent(db, subscription, quote.id);
  if (!existing) {
    const terms = taxPolicy();
    if (!terms || !pricingAvailable() || terms.version !== quote.tax_policy_version ||
        terms.basisPoints !== quote.tax_basis_points) throw problem('paid_upgrade_quote_stale');
    if (Date.parse(quote.period_end) - Date.parse(quote.expires_at) < MINIMUM_RUNWAY_MS - 10 * 60_000 ||
        quote.total_paise < 100) throw problem('paid_upgrade_payment_window_unavailable');
    const target = plans.find(plan => plan.id === quote.target_plan_version && plan.amount_paise === quote.target_amount_paise &&
      plan.currency === quote.currency);
    if (!target) throw problem('paid_upgrade_catalog_changed');
    const providerPlan = await billing.verifiedProviderPlan(target, gateway);
    await billing.result(db.rpc('confirm_paid_upgrade_quote', {
      p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId, p_target_provider_plan: providerPlan,
      p_consent_version: CONSENT, p_total_paise: quote.total_paise, p_currency: quote.currency,
      p_tax_policy_version: terms.version, p_tax_basis_points: terms.basisPoints
    }));
  }
  const latest = await readIntent(db, subscription, quote.id);
  if (!latest) throw problem('paid_upgrade_not_found', 404);
  const current = intentView(quote, latest, subscription);
  if (current.stage !== 'authorize') return { upgrade: current };
  await mandate.prepare(owner, dependencies);
  await mandate.preparePredecessorHold(owner, dependencies);
  const authorization = await mandate.authorizationSession(owner, dependencies);
  if (!authorization) await mandate.verifyAuthorization(owner, dependencies);
  const [upgraded, currentSubscription] = await Promise.all([
    readIntent(db, subscription, quote.id), ownedSubscription(owner, db)
  ]);
  const upgrade = intentView(quote, upgraded, currentSubscription);
  return { upgrade, authorization: upgrade.stage === 'authorize' ? authorization : null };
}

async function action(owner, operation, input) {
  const dependencies = checkoutDependencies(owner.brandId);
  const { db } = dependencies;
  const subscription = await ownedSubscription(owner, db);
  const quote = await readQuote(owner, db, subscription);
  const intent = await readIntent(db, subscription, quote.id);
  if (!intent) throw problem('paid_upgrade_not_found', 404);
  const { stage } = intentView(quote, intent, subscription);
  let checkoutUrl = null;
  if (operation === 'payment') {
    if (!consentMatches(input, quote, PAYMENT_CONSENT)) throw problem('paid_upgrade_payment_consent_mismatch', 400);
    if (stage === 'payment' || stage === 'checkout') {
      await mandate.prepareProration(owner, { consent: PAYMENT_CONSENT, totalPaise: quote.total_paise, currency: quote.currency }, dependencies);
      checkoutUrl = await mandate.prorationCheckoutUrl(owner, dependencies);
    }
  } else if (operation === 'cancel') {
    if (['authorize', 'payment', 'checkout', 'checking_payment', 'closing'].includes(stage)) {
      await mandate.abort(owner, dependencies);
    }
  } else if (['checkout', 'checking_payment', 'closing', 'applying'].includes(stage)) {
    await mandate.recover(owner, dependencies);
  } else if (stage === 'authorize' && intent.provider_bound_at && intent.predecessor_pause_verified_at) {
    await mandate.verifyAuthorization(owner, dependencies);
  }
  const current = await ownedSubscription(owner, db);
  const latest = await readIntent(db, current, quote.id);
  const upgrade = intentView(quote, latest, current);
  return { upgrade, checkoutUrl: upgrade.stage === 'checkout' ? checkoutUrl : null };
}

module.exports = { activeStatus, issueQuote, confirm, action };
