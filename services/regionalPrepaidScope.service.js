const {
  creditOfferEnabled, getRegionalCreditOffer, getRegionalCreditRechargeVersion, isScopedInrMandateTarget
} = require('./creditBillingCatalog.service');

const packageVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const currentInrRecharge = getRegionalCreditOffer('india').recharge;
const historicalInrRecharge = getRegionalCreditRechargeVersion('india', 'credit-recharge-inr-v2');
const scopedInrTariffs = [currentInrRecharge, historicalInrRecharge];

function isScopedInrPrepaidTarget(brandId, env = process.env) {
  return isScopedInrMandateTarget(brandId, env) && env.REGIONAL_INR_PREPAID_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT === env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT;
}

function scopedInrPackageVersion(env = process.env) {
  const version = env.REGIONAL_INR_PREPAID_TEST_PACKAGE_VERSION;
  return packageVersionPattern.test(version || '') ? version : null;
}

function matchesScopedInrProviderAmount(currency, totalMinor) {
  return scopedInrTariffs.some(tariff => currency === tariff.currency && totalMinor === tariff.amountMinor);
}

function matchesScopedInrOrder(terms) {
  const price = scopedInrTariffs.find(tariff => tariff.version === terms?.priceVersion);
  return Boolean(price && terms.currency === price.currency && terms.totalMinor === price.amountMinor);
}

function matchesScopedInrReviewedQuote(quote, env = process.env) {
  return matchesScopedInrOrder(quote) &&
    typeof quote.packageVersion === 'string' && packageVersionPattern.test(quote.packageVersion) &&
    (quote.priceVersion === historicalInrRecharge.version || quote.packageVersion === scopedInrPackageVersion(env)) &&
    quote.netMinor === quote.totalMinor && quote.taxMinor === 0 && quote.taxBasisPoints === 0 &&
    quote.creditTokens === 1000000;
}

function matchesScopedInrQuote(quote, env = process.env) {
  return matchesScopedInrReviewedQuote(quote, env) && quote.priceVersion === currentInrRecharge.version;
}

function regionalPrepaidCaptureWebhookConfig(env = process.env) {
  const brand = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_BRAND;
  const account = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT;
  const secret = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET;
  const scopedInr = isScopedInrPrepaidTarget(brand, env);
  if (!creditOfferEnabled(env) || (env.BILLING_TEST_ENABLED !== 'true' && !scopedInr) ||
      env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED !== 'true' ||
      typeof brand !== 'string' || brand === 'teviq' || !/^[A-Za-z0-9_-]{1,200}$/.test(brand) ||
      !/^acc_[A-Za-z0-9]{1,80}$/.test(account || '') ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
      !secret || secret === env.RAZORPAY_WEBHOOK_SECRET || secret === env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET ||
      !env.SUPABASE_SERVICE_ROLE_KEY) return null;

  return { brand, account, secret, scopedInr };
}

module.exports = {
  isScopedInrPrepaidTarget, scopedInrPackageVersion, matchesScopedInrProviderAmount,
  matchesScopedInrOrder, matchesScopedInrReviewedQuote, matchesScopedInrQuote, regionalPrepaidCaptureWebhookConfig
};
