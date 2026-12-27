const { isBillingTestDatabaseConfigured } = require('../config/env');
const { INR_PREPAID_PRICE_PAISE_PER_MILLION, configuredWalletRechargeTaxBps } = require('./walletPricing.service');

const unitsPerCredit = 1_000;
const stagingDatabase = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const subscription = Object.freeze({
  version: 'credit-subscription-inr-v1',
  name: 'Teviq',
  amountMinor: 99_900,
  currency: 'INR',
  interval: 'month',
  monthlyCredits: 1_000,
  channels: Object.freeze(['widget', 'whatsapp', 'instagram']),
  trialDays: 3
});
const creditSubscriptionPlan = Object.freeze({
  id: subscription.version,
  name: subscription.name,
  amount_paise: subscription.amountMinor,
  currency: subscription.currency,
  features: subscription.channels,
  max_calls_per_day: 30,
  max_tokens_per_day: 30_000
});
const creditTestProviderPlanName = 'Teviq AI Credits INR v1 (Test)';
const testPaidDailySafetyUnits = 36_000;
const rechargePrice = Object.freeze({
  version: 'credit-recharge-inr-test-v1',
  currency: subscription.currency,
  priceQuantity: 1_000_000 / unitsPerCredit,
  amountMinor: INR_PREPAID_PRICE_PAISE_PER_MILLION,
  minimumCredits: 500,
  maximumCredits: 10_000,
  suggestedQuantities: Object.freeze([500, 1_000, 2_000, 5_000, 10_000]),
  recommendedQuantity: 1_000
});

function regionalOffer(market, currency, subscriptionVersion, monthlyAmountMinor, rechargeVersion, rechargeAmountMinor) {
  return Object.freeze({
    market,
    includedConversationEstimate: 150,
    subscription: Object.freeze({
      ...subscription,
      productId: 'teviq',
      version: subscriptionVersion,
      currency,
      amountMinor: monthlyAmountMinor
    }),
    recharge: Object.freeze({
      version: rechargeVersion,
      currency,
      priceQuantity: 1_000,
      amountMinor: rechargeAmountMinor
    })
  });
}

const indiaCreditOfferV2 = regionalOffer('india', 'INR', 'credit-subscription-inr-v2', 99_900, 'credit-recharge-inr-v2', 20_000);
const indiaCreditOfferWithCurrentRecharge = regionalOffer(
  'india', 'INR', 'credit-subscription-inr-v2', 99_900, 'credit-recharge-inr-v3', 19_900
);
const internationalCreditOfferV1 = regionalOffer('international', 'USD', 'credit-subscription-usd-v1', 1_999, 'credit-recharge-usd-v1', 399);
const regionalOffers = Object.freeze({ india: indiaCreditOfferWithCurrentRecharge, international: internationalCreditOfferV1 });
// Keep issued tariffs available when the current offer changes.
const regionalOfferHistory = Object.freeze([indiaCreditOfferV2, ...Object.values(regionalOffers)]);

function getRegionalCreditOffer(market) {
  return typeof market === 'string' && Object.hasOwn(regionalOffers, market) ? regionalOffers[market] : null;
}

function getRegionalCreditRechargeVersion(market, version) {
  return regionalOfferHistory.find(offer => offer.market === market && offer.recharge.version === version)?.recharge ?? null;
}

function roundRatio(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

function creditRechargeQuote(price, credits, taxBps) {
  if (!Number.isSafeInteger(taxBps) || taxBps < 0 || taxBps > 10_000) {
    throw new RangeError('recharge_tax_unavailable');
  }
  const net = roundRatio(BigInt(credits) * BigInt(price.amountMinor), BigInt(price.priceQuantity));
  const tax = roundRatio(net * BigInt(taxBps), 10_000n);
  const total = net + tax;
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('invalid_credit_quantity');
  return {
    priceVersion: price.version,
    currency: price.currency,
    credits,
    netMinor: Number(net),
    taxMinor: Number(tax),
    totalMinor: Number(total),
    taxBps
  };
}

function quoteCreditRecharge(credits, taxBps) {
  if (!Number.isSafeInteger(credits) || credits < rechargePrice.minimumCredits || credits > rechargePrice.maximumCredits) {
    throw new RangeError('invalid_credit_quantity');
  }
  return creditRechargeQuote(rechargePrice, credits, taxBps);
}

// This quote prices units only. Purchase eligibility, minimum charge and the
// verified billing market must be enforced before creating a provider order.
function quoteRegionalCreditRecharge(market, credits, taxBps) {
  const offer = getRegionalCreditOffer(market);
  if (!offer) throw new RangeError('credit_market_unavailable');
  if (!Number.isSafeInteger(credits) || credits < 1) throw new RangeError('invalid_credit_quantity');
  const quote = creditRechargeQuote(offer.recharge, credits, taxBps);
  if (quote.netMinor === 0) throw new RangeError('invalid_credit_quantity');
  return quote;
}

function creditOfferEnabled(env) {
  return env.CREDIT_BILLING_OFFER_TEST_ENABLED === 'true' && env.NODE_ENV === 'staging' &&
    isBillingTestDatabaseConfigured(env) && new URL(env.SUPABASE_URL).origin === stagingDatabase;
}

function creditSubscriptionTargeted(brandId, env = process.env) {
  return env.CREDIT_SUBSCRIPTION_TEST_ENABLED === 'true' &&
    typeof brandId === 'string' && brandId.length > 0 && brandId !== 'teviq' &&
    env.CREDIT_SUBSCRIPTION_TEST_BRAND === brandId;
}

function creditTrialOffer(brandId, env = process.env) {
  if (!creditSubscriptionTargeted(brandId, env) || !creditOfferEnabled(env) ||
      env.BILLING_TEST_ENABLED !== 'true' || env.WORKSPACE_TEAM_STAGING_ENABLED !== 'true' ||
      env.AI_TRIAL_METERING_ENABLED !== 'true' || env.AI_WALLET_FOUNDATION_ENABLED !== 'true' ||
      env.AI_FUNDED_USAGE_ENABLED !== 'true' || !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
      !env.RAZORPAY_KEY_SECRET) return null;

  const raw = env.CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,3}$/.test(raw)) return null;
  const trialCredits = Number(raw);
  if (trialCredits > subscription.monthlyCredits) return null;
  try {
    const mappings = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS || '{}');
    creditProviderPlanMapping(mappings);
  } catch {
    return null;
  }
  return {
    ...subscription,
    trialCredits,
    paidDailySafetyUnits: env.CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED === 'true' ? testPaidDailySafetyUnits : null
  };
}

function creditProviderPlanMapping(mappings, version = subscription.version) {
  const providerPlan = mappings?.[version];
  if (typeof providerPlan !== 'string' || !/^plan_[A-Za-z0-9]+$/.test(providerPlan) ||
      Object.entries(mappings).some(([otherVersion, id]) => otherVersion !== version && id === providerPlan)) {
    throw new Error('credit_plan_not_configured');
  }
  return providerPlan;
}

async function verifyRegionalCreditProviderPlan(gateway, mappings, market) {
  const offer = getRegionalCreditOffer(market);
  if (!offer) throw new Error('credit_market_unavailable');
  const { version, currency, amountMinor } = offer.subscription;
  const testPlanName = `Teviq AI Credits ${currency} ${version.split('-').at(-1)} (Test)`;
  const providerPlanId = creditProviderPlanMapping(mappings, version);
  const plan = await gateway.plan(providerPlanId);
  if (plan?.id !== providerPlanId || plan.entity !== 'plan' || plan.period !== 'monthly' || plan.interval !== 1 ||
      plan.item?.name !== testPlanName || plan.item?.amount !== amountMinor || plan.item?.currency !== currency) {
    throw new Error('credit_plan_terms_mismatch');
  }
  return { version, providerPlanId, amountMinor, currency, period: plan.period, interval: plan.interval };
}

// This rollout can stage consent only for the founder-approved synthetic India workspace.
// An operator selects one reviewed synthetic fixture at a time. Keep the
// original fixture eligible for read-only recovery when explicitly selected.
const indiaQaContractWorkspaces = new Set([
  'teviq-billing-qa-5b5960340dba',
  'teviq-billing-qa-7c1dd417ec11'
]);

function isIndiaQaContractPreparation(env) {
  return env.BILLING_TEST_ENABLED === 'false' && creditOfferEnabled(env) &&
    env.WORKSPACE_TEAM_STAGING_ENABLED === 'true' &&
    env.REGIONAL_CREDIT_CONTRACT_TEST_ENABLED === 'true' &&
    indiaQaContractWorkspaces.has(env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND);
}

function isScopedInrMandateTarget(brandId, env = process.env) {
  return isIndiaQaContractPreparation(env) && brandId === env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND &&
    /^acc_[A-Za-z0-9]{1,80}$/.test(env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT || '') &&
    /^rzp_test_[A-Za-z0-9]{1,80}$/.test(env.RAZORPAY_KEY_ID || '') && Boolean(env.RAZORPAY_KEY_SECRET);
}

function isRegionalCreditTestEnvironment(env, gateway) {
  const keyId = env?.RAZORPAY_KEY_ID;
  return env?.NODE_ENV === 'staging' && (env.BILLING_TEST_ENABLED === 'true' || isIndiaQaContractPreparation(env)) &&
    isBillingTestDatabaseConfigured(env) && new URL(env.SUPABASE_URL).origin === stagingDatabase &&
    typeof keyId === 'string' && /^rzp_test_[A-Za-z0-9]+$/.test(keyId) &&
    gateway?.keyId === keyId && typeof gateway.plan === 'function';
}

// marketProjection comes from the service-only reviewed workspace market RPC.
// Checkout must recheck the exact binding in its transaction before using these terms.
async function buildRegionalCreditSubscriptionSnapshot({ marketProjection, gateway, mappings, env = process.env } = {}) {
  if (!marketProjection || Object.getPrototypeOf(marketProjection) !== Object.prototype ||
      Object.keys(marketProjection).length !== 3 ||
      !['market', 'currency', 'policyVersion'].every(key => Object.hasOwn(marketProjection, key))) {
    throw new Error('reviewed_billing_market_unavailable');
  }
  const { market, currency, policyVersion } = marketProjection;
  if (isIndiaQaContractPreparation(env) &&
      (market !== 'india' || currency !== 'INR' || policyVersion !== 'india-billing-country-v1')) {
    throw new Error('reviewed_billing_market_unavailable');
  }
  const offer = getRegionalCreditOffer(market);
  if (!offer || currency !== offer.subscription.currency ||
      typeof policyVersion !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(policyVersion)) {
    throw new Error('reviewed_billing_market_unavailable');
  }
  if (!isRegionalCreditTestEnvironment(env, gateway)) {
    throw new Error('isolated_staging_test_mode_required');
  }
  if (!mappings || Object.getPrototypeOf(mappings) !== Object.prototype ||
      !Object.hasOwn(mappings, offer.subscription.version)) throw new Error('credit_plan_not_configured');

  const plan = await verifyRegionalCreditProviderPlan(gateway, mappings, market);
  return Object.freeze({
    market,
    policyVersion,
    commercialVersion: plan.version,
    amountMinor: plan.amountMinor,
    currency: plan.currency,
    monthlyCredits: offer.subscription.monthlyCredits,
    channels: offer.subscription.channels,
    interval: offer.subscription.interval,
    intervalCount: plan.interval,
    providerPlanId: plan.providerPlanId
  });
}

function creditOfferPreview(env) {
  if (!creditOfferEnabled(env)) {
    return null;
  }
  const taxBps = configuredWalletRechargeTaxBps(env);
  return {
    mode: 'staging-preview',
    subscription,
    recharge: {
      priceVersion: rechargePrice.version,
      minimumCredits: rechargePrice.minimumCredits,
      maximumCredits: rechargePrice.maximumCredits,
      recommendedQuantity: rechargePrice.recommendedQuantity,
      packages: taxBps === null ? [] : rechargePrice.suggestedQuantities.map(credits => quoteCreditRecharge(credits, taxBps)),
      taxConfigured: taxBps !== null
    }
  };
}

function regionalCreditOffersPreview(env) {
  if (!creditOfferEnabled(env) || env.REGIONAL_CREDIT_OFFER_PREVIEW_TEST_ENABLED !== 'true') return null;

  return Object.values(regionalOffers).map(({ market, subscription, recharge }) => {
    const { version, name, amountMinor, currency, interval, monthlyCredits, channels } = subscription;
    return {
      market, version, name, amountMinor, currency, interval, monthlyCredits, channels,
      trial: {
        requiresAutopay: true, authorizationWindowHours: 6, maximumAccessHours: 72,
        minimumAccessHours: market === 'india' ? 66 : 72,
        firstChargeAfterSetupHours: market === 'india' ? 72 : 78
      },
      recharge: { version: recharge.version, priceQuantity: recharge.priceQuantity, amountMinor: recharge.amountMinor }
    };
  });
}

module.exports = { unitsPerCredit, quoteCreditRecharge, creditOfferEnabled, creditOfferPreview,
  creditSubscriptionPlan, creditSubscriptionTargeted, creditTrialOffer, creditProviderPlanMapping, creditTestProviderPlanName,
  getRegionalCreditOffer, getRegionalCreditRechargeVersion, quoteRegionalCreditRecharge, verifyRegionalCreditProviderPlan, buildRegionalCreditSubscriptionSnapshot,
  regionalCreditOffersPreview, isRegionalCreditTestEnvironment, isIndiaQaContractPreparation, isScopedInrMandateTarget };
