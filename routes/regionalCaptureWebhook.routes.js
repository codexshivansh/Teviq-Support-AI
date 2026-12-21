const { createHash } = require('node:crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { creditOfferEnabled } = require('../services/creditBillingCatalog.service');
const { verifyWebhookSignature } = require('../services/billingVerification.service');

function createRegionalCaptureWebhook({ env = process.env, connect = createClient } = {}) {
  const router = express.Router();

  router.post('/', async (req, res) => {
    const brand = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_BRAND;
    const account = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT;
    const secret = env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET;
    if (!creditOfferEnabled(env) || env.BILLING_TEST_ENABLED !== 'true' ||
        env.REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED !== 'true' ||
        typeof brand !== 'string' || brand === 'teviq' || !/^[A-Za-z0-9_-]{1,200}$/.test(brand) ||
        !/^acc_[A-Za-z0-9]{1,80}$/.test(account || '') ||
        !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') ||
        !secret || secret === env.RAZORPAY_WEBHOOK_SECRET || !env.SUPABASE_SERVICE_ROLE_KEY) return res.sendStatus(404);
    if (!verifyWebhookSignature(req.rawBody, req.get('x-razorpay-signature'), secret)) return res.sendStatus(401);
    if (req.body?.entity !== 'event' || req.body.account_id !== account) return res.sendStatus(403);
    if (req.body.event !== 'payment.captured') return res.sendStatus(200);

    const payment = req.body.payload?.payment?.entity;
    const eventId = req.get('x-razorpay-event-id');
    if (payment?.entity !== 'payment' || payment.status !== 'captured' || payment.captured !== true ||
        !/^pay_[A-Za-z0-9]{1,80}$/.test(payment.id || '') || !/^order_[A-Za-z0-9]{1,80}$/.test(payment.order_id || '') ||
        !['INR', 'USD'].includes(payment.currency) || !Number.isSafeInteger(payment.amount) || payment.amount <= 0 ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(eventId || '')) return res.sendStatus(400);

    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const result = await db.rpc('record_verified_regional_prepaid_capture', {
        p_brand: brand, p_order: payment.order_id, p_payment: payment.id,
        p_currency: payment.currency, p_total_minor: payment.amount, p_event: eventId,
        p_body_digest: createHash('sha256').update(req.rawBody).digest('hex')
      });
      if (!result.error && ['recorded', 'already_recorded', 'unmatched'].includes(result.data)) return res.sendStatus(200);
      if (!result.error && ['capture_mismatch', 'capture_conflict'].includes(result.data)) return res.sendStatus(409);
    } catch { /* Return a retryable provider response. */ }
    return res.sendStatus(503);
  });

  return router;
}

module.exports = { createRegionalCaptureWebhook };
