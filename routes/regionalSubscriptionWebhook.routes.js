const { createHash } = require('node:crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { verifyWebhookSignature } = require('../services/billingVerification.service');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { creditOfferEnabled } = require('../services/creditBillingCatalog.service');
const { recordRegionalPaidCycle } = require('../services/regionalPaidCycle.service');

function createRegionalSubscriptionWebhook({
  env = process.env, connect = createClient, createGateway = createSubscriptionGateway, createAdjustments = createBillingGateway
} = {}) {
  const router = express.Router();
  router.post('/', async (req, res) => {
    const brand = env.REGIONAL_PAID_CYCLE_TEST_BRAND;
    const account = env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT;
    const secret = env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET;
    if (!creditOfferEnabled(env) || env.BILLING_TEST_ENABLED !== 'true' ||
        env.REGIONAL_PAID_CYCLE_TEST_ENABLED !== 'true' || env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ENABLED !== 'true' ||
        typeof brand !== 'string' || brand === 'teviq' || !/^[A-Za-z0-9_-]{1,200}$/.test(brand) ||
        !/^acc_[A-Za-z0-9]{1,80}$/.test(account || '') || !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
        !secret || secret === env.RAZORPAY_WEBHOOK_SECRET || secret === env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET ||
        !env.SUPABASE_SERVICE_ROLE_KEY || !env.RAZORPAY_KEY_SECRET) return res.sendStatus(404);
    if (!verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), secret)) return res.sendStatus(401);
    if (req.body?.entity !== 'event' || req.body.account_id !== account) return res.sendStatus(403);
    if (req.body.event !== 'subscription.charged') return res.sendStatus(200);

    const subscription = req.body.payload?.subscription?.entity;
    const payment = req.body.payload?.payment?.entity;
    const eventId = req.get('x-razorpay-event-id');
    // The captured payment and invoice pointers are used only after matching
    // the reviewed mandate and independently reading the provider objects.
    if (subscription?.entity !== 'subscription' || !/^sub_[A-Za-z0-9]{1,120}$/.test(subscription.id || '') ||
        !/^plan_[A-Za-z0-9]+$/.test(subscription.plan_id || '') || subscription.quantity !== 1 ||
        payment?.entity !== 'payment' || payment.status !== 'captured' || !/^pay_[A-Za-z0-9]{1,120}$/.test(payment.id || '') ||
        !/^inv_[A-Za-z0-9]{1,120}$/.test(payment.invoice_id || '') || !['INR','USD'].includes(payment.currency) ||
        !Number.isSafeInteger(payment.amount) || payment.amount <= 0 || payment.amount > 2147483647 ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(eventId || '')) return res.sendStatus(400);

    const digest = createHash('sha256').update(req.rawBody).digest('hex');
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc('record_regional_subscription_charge_receipt', {
        p_brand: brand, p_subscription: subscription.id, p_plan: subscription.plan_id, p_payment: payment.id,
        p_invoice: payment.invoice_id, p_currency: payment.currency, p_total_minor: payment.amount,
        p_event: eventId, p_digest: digest
      });
      if (error) return res.sendStatus(503);
      if (data?.status === 'unmatched' || data?.status === 'complete') return res.sendStatus(200);
      if (['receipt_mismatch','receipt_conflict'].includes(data?.status)) return res.sendStatus(409);
      if (data?.status !== 'ready') return res.sendStatus(503);
      const credentials = { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET };
      const result = await recordRegionalPaidCycle({
        brandId: brand, mandate: data.mandate, signedReceipt: {
          providerSubscriptionId: subscription.id, paymentId: payment.id, invoiceId: payment.invoice_id, reference: 'sha256:' + digest
        }
      }, { db, env, gateway: createGateway(credentials), adjustments: createAdjustments(credentials) });
      if (result === 'recorded' || result === 'already_recorded') return res.sendStatus(200);
    } catch { /* Keep the persisted receipt available for provider retry. */ }
    return res.sendStatus(503);
  });
  return router;
}

module.exports = { createRegionalSubscriptionWebhook };
