const { creditOfferEnabled, isScopedInrMandateTarget } = require('./creditBillingCatalog.service');

const packageVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const inrRechargePriceVersion = 'credit-recharge-inr-v2';
const inrRechargeMinor = 20000;

function isScopedInrPrepaidTarget(brandId, env = process.env) {
  return isScopedInrMandateTarget(brandId, env) && env.REGIONAL_INR_PREPAID_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT === env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT;
}

function scopedInrPackageVersion(env = process.env) {
  const version = env.REGIONAL_INR_PREPAID_TEST_PACKAGE_VERSION;
  return packageVersionPattern.test(version || '') ? version : null;
}

function matchesScopedInrAmount(currency, totalMinor) {
  return currency === 'INR' && totalMinor === inrRechargeMinor;
}

function matchesScopedInrQuote(quote, env = process.env) {
  const version = scopedInrPackageVersion(env);
  return Boolean(version && quote?.packageVersion === version && quote.priceVersion === inrRechargePriceVersion &&
    matchesScopedInrAmount(quote.currency, quote.totalMinor) && quote.netMinor === inrRechargeMinor &&
    quote.taxMinor === 0 && quote.taxBasisPoints === 0 && quote.creditTokens === 1000000);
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
  inrRechargePriceVersion, isScopedInrPrepaidTarget, scopedInrPackageVersion, matchesScopedInrAmount,
  matchesScopedInrQuote, regionalPrepaidCaptureWebhookConfig
};
