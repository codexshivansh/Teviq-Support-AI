const { createHash } = require('node:crypto');
const { isRegionalRenewalLifecycleEvent, readRegionalRenewalLifecycleEvent } = require('./regionalRenewalEvidence.service');
const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { isScopedInrMandateTarget } = require('./inrMandateSetup.service');

function regionalSubscriptionWebhookConfig(env = process.env) {
  const brand = env.REGIONAL_PAID_CYCLE_TEST_BRAND;
  const account = env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT;
  const secret = env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET;
  const scopedInr = isScopedInrMandateTarget(brand, env) && account === env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT;
  if (!creditOfferEnabled(env) || (env.BILLING_TEST_ENABLED !== 'true' && !scopedInr) ||
      env.REGIONAL_PAID_CYCLE_TEST_ENABLED !== 'true' || env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED !== 'true' ||
      typeof brand !== 'string' || brand === 'teviq' || !/^[A-Za-z0-9_-]{1,200}$/.test(brand) ||
      !/^acc_[A-Za-z0-9]{1,80}$/.test(account || '') || !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
      !secret || secret === env.RAZORPAY_WEBHOOK_SECRET || secret === env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET ||
      !env.SUPABASE_SERVICE_ROLE_KEY || !env.RAZORPAY_KEY_SECRET) return null;
  return { brand, account, secret, scopedInr };
}

function regionalRenewalIngressEnabled(brand, env = process.env) {
  return env.REGIONAL_SUBSCRIPTION_RENEWAL_INGRESS_TEST_ENABLED === 'true' &&
    env.REGIONAL_RENEWAL_EVIDENCE_TEST_ENABLED === 'true' && env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND === brand;
}

function readRegionalSubscriptionCharge(event) {
  const subscription = event.payload?.subscription?.entity;
  const payment = event.payload?.payment?.entity;
  if (subscription?.entity !== 'subscription' || !/^sub_[A-Za-z0-9]{1,120}$/.test(subscription.id || '') ||
      !/^plan_[A-Za-z0-9]+$/.test(subscription.plan_id || '') || subscription.quantity !== 1 ||
      payment?.entity !== 'payment' || payment.status !== 'captured' || !/^pay_[A-Za-z0-9]{1,120}$/.test(payment.id || '') ||
      !/^inv_[A-Za-z0-9]{1,120}$/.test(payment.invoice_id || '') || !['INR','USD'].includes(payment.currency) ||
      !Number.isSafeInteger(payment.amount) || payment.amount <= 0 || payment.amount > 2147483647) return null;
  return {
    p_subscription: subscription.id, p_plan: subscription.plan_id, p_payment: payment.id,
    p_invoice: payment.invoice_id, p_currency: payment.currency, p_total_minor: payment.amount
  };
}

// A legacy signature never substitutes for the separately authenticated receipt.
async function regionalSubscriptionChargeLegacyResponse(event, db, env = process.env) {
  const config = regionalSubscriptionWebhookConfig(env);
  if (!config || event?.entity !== 'event' || event.account_id !== config.account || event.event !== 'subscription.charged') return null;
  const charge = readRegionalSubscriptionCharge(event);
  const { data, error } = await db.rpc('read_regional_subscription_charge_delivery', {
    p_brand: config.brand,
    ...(charge || { p_subscription: event.payload?.subscription?.entity?.id, p_plan: null, p_payment: null,
      p_invoice: null, p_currency: null, p_total_minor: null })
  });
  if (!error && data === 'unmatched') return null;
  if (!error && data === 'regional_receipt_recorded') return 200;
  return 503;
}

async function regionalSubscriptionLegacyResponse(event, rawBody, db, env = process.env) {
  if (!isRegionalRenewalLifecycleEvent(event?.event)) {
    return regionalSubscriptionChargeLegacyResponse(event, db, env);
  }
  const config = regionalSubscriptionWebhookConfig(env);
  if (!config || !regionalRenewalIngressEnabled(config.brand, env)) return null;

  const evidence = event.entity === 'event' && event.account_id === config.account
    ? readRegionalRenewalLifecycleEvent(event) : null;
  const { data, error } = await db.rpc('read_regional_renewal_delivery', {
    p_brand: config.brand,
    ...(evidence || { p_subscription: event.payload?.subscription?.entity?.id, p_plan: null,
      p_first_debit: null, p_kind: null, p_status: null, p_at: null }),
    p_digest: evidence ? createHash('sha256').update(rawBody).digest('hex') : null
  });
  if (!error && data === 'unmatched') return null;
  if (!error && data === 'regional_receipt_recorded') return 200;
  return 503;
}

module.exports = { regionalSubscriptionWebhookConfig, regionalRenewalIngressEnabled,
  readRegionalSubscriptionCharge, regionalSubscriptionLegacyResponse };
