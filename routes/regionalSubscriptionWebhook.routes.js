const { createHash } = require('node:crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { verifyWebhookSignature } = require('../services/billingVerification.service');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { regionalSubscriptionWebhookConfig, readRegionalSubscriptionCharge } =
  require('../services/regionalSubscriptionWebhookEvidence.service');
const { recordRegionalPaidCycle } = require('../services/regionalPaidCycle.service');

function createRegionalSubscriptionWebhook({
  env = process.env, connect = createClient, createGateway = createSubscriptionGateway, createAdjustments = createBillingGateway
} = {}) {
  const router = express.Router();
  router.post('/', async (req, res) => {
    const config = regionalSubscriptionWebhookConfig(env);
    if (!config) return res.sendStatus(404);
    const { brand, account, secret } = config;
    if (!verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), secret)) return res.sendStatus(401);
    if (req.body?.entity !== 'event' || req.body.account_id !== account) return res.sendStatus(403);
    if (req.body.event !== 'subscription.charged') return res.sendStatus(200);

    const charge = readRegionalSubscriptionCharge(req.body);
    const eventId = req.get('x-razorpay-event-id');
    if (!charge || !/^[A-Za-z0-9_-]{1,128}$/.test(eventId || '')) return res.sendStatus(400);

    const digest = createHash('sha256').update(req.rawBody).digest('hex');
    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const { data, error } = await db.rpc('record_regional_subscription_charge_receipt', {
        p_brand: brand, ...charge, p_event: eventId, p_digest: digest
      });
      if (error) return res.sendStatus(503);
      if (data?.status === 'unmatched' || data?.status === 'complete') return res.sendStatus(200);
      if (['receipt_mismatch','receipt_conflict'].includes(data?.status)) return res.sendStatus(409);
      if (data?.status !== 'ready') return res.sendStatus(503);
      const credentials = { keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET };
      const result = await recordRegionalPaidCycle({
        brandId: brand, mandate: data.mandate, signedReceipt: {
          providerSubscriptionId: charge.p_subscription, paymentId: charge.p_payment, invoiceId: charge.p_invoice, reference: 'sha256:' + digest
        }
      }, { db, env, gateway: createGateway(credentials), adjustments: createAdjustments(credentials) });
      if (result === 'recorded' || result === 'already_recorded') return res.sendStatus(200);
    } catch { /* Keep the persisted receipt available for provider retry. */ }
    return res.sendStatus(503);
  });
  return router;
}

module.exports = { createRegionalSubscriptionWebhook };
