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

function roundRatio(numerator, denominator) {
  return (numerator + denominator / 2n) / denominator;
}

function quoteCreditRecharge(credits, taxBps) {
  if (!Number.isSafeInteger(credits) || credits < rechargePrice.minimumCredits || credits > rechargePrice.maximumCredits) {
    throw new RangeError('invalid_credit_quantity');
  }
  if (!Number.isSafeInteger(taxBps) || taxBps < 0 || taxBps > 10_000) {
    throw new RangeError('recharge_tax_unavailable');
  }
  const net = roundRatio(BigInt(credits) * BigInt(rechargePrice.amountMinor), BigInt(rechargePrice.priceQuantity));
  const tax = roundRatio(net * BigInt(taxBps), 10_000n);
  return {
    priceVersion: rechargePrice.version,
    currency: rechargePrice.currency,
    credits,
    netMinor: Number(net),
    taxMinor: Number(tax),
    totalMinor: Number(net + tax),
    taxBps
  };
}

function creditOfferEnabled(env) {
  return env.CREDIT_BILLING_OFFER_TEST_ENABLED === 'true' && env.NODE_ENV === 'staging' &&
    isBillingTestDatabaseConfigured(env) && new URL(env.SUPABASE_URL).origin === stagingDatabase;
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

module.exports = { unitsPerCredit, quoteCreditRecharge, creditOfferEnabled, creditOfferPreview };
