const { createHash } = require('node:crypto');
const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { creditOfferEnabled } = require('../services/creditBillingCatalog.service');
const { verifyWebhookSignature } = require('../services/billingVerification.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { DISPUTE_EVENTS } = require('../services/paidUpgradeFinancialReview.service');

const refundEvents = new Set(['refund.created', 'refund.processed', 'refund.failed', 'refund.speed_changed']);
const paymentId = /^pay_[A-Za-z0-9]{1,80}$/;
const orderId = /^order_[A-Za-z0-9]{1,80}$/;

function positiveMinor(amount) {
  return Number.isSafeInteger(amount) && amount > 0;
}

async function recordAdjustment(event, kind, { db, gateway, evidence }) {
  const claim = event.payload?.[kind]?.entity;
  const idPattern = kind === 'refund' ? /^rfnd_[A-Za-z0-9]{1,80}$/ : /^disp_[A-Za-z0-9]{1,80}$/;
  if (claim?.entity !== kind || !idPattern.test(claim.id || '') ||
      !paymentId.test(claim.payment_id || '') || !positiveMinor(claim.amount)) {
    return { data: 'invalid_event' };
  }

  const payment = await gateway().payment(claim.payment_id);
  if (payment?.entity !== 'payment' || payment.id !== claim.payment_id ||
      !positiveMinor(payment.amount) || !/^[A-Z]{3}$/.test(payment.currency || '') ||
      (claim.currency !== undefined && claim.currency !== payment.currency)) {
    throw new Error('regional_adjustment_payment_mismatch');
  }
  if (payment.order_id === null || !['INR', 'USD'].includes(payment.currency)) return { data: 'unmatched' };
  if (!orderId.test(payment.order_id || '')) throw new Error('regional_adjustment_payment_mismatch');

  return db.rpc('record_signed_regional_prepaid_adjustment', {
    ...evidence,
    p_order: payment.order_id, p_payment: payment.id, p_currency: payment.currency, p_total_minor: payment.amount,
    p_event_type: event.event, p_adjustment: claim.id, p_adjustment_minor: claim.amount
  });
}

function createRegionalCaptureWebhook({ env = process.env, connect = createClient, createGateway = createBillingGateway } = {}) {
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
    const event = req.body;
    const capture = event.event === 'payment.captured';
    const kind = refundEvents.has(event.event) ? 'refund' : DISPUTE_EVENTS.has(event.event) ? 'dispute' : null;
    if (!capture && !kind) return res.sendStatus(200);

    const eventId = req.get('x-razorpay-event-id');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(eventId || '')) return res.sendStatus(400);
    const payment = event.payload?.payment?.entity;
    if (capture && (payment?.entity !== 'payment' || payment.status !== 'captured' || payment.captured !== true ||
        !paymentId.test(payment.id || '') || !orderId.test(payment.order_id || '') ||
        !['INR', 'USD'].includes(payment.currency) || !positiveMinor(payment.amount))) return res.sendStatus(400);

    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      const evidence = {
        p_brand: brand, p_event: eventId, p_body_digest: createHash('sha256').update(req.rawBody).digest('hex')
      };
      const result = capture ? await db.rpc('record_verified_regional_prepaid_capture', {
        ...evidence, p_order: payment.order_id, p_payment: payment.id, p_currency: payment.currency, p_total_minor: payment.amount,
        p_payment_created_epoch: positiveMinor(payment.created_at) ? payment.created_at : null,
        p_event_created_epoch: positiveMinor(event.created_at) ? event.created_at : null
      }) : await recordAdjustment(event, kind, {
        db, evidence, gateway: () => createGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET })
      });
      if (!result.error && ['recorded', 'already_recorded', 'unmatched'].includes(result.data)) return res.sendStatus(200);
      if (!result.error && result.data === 'invalid_event') return res.sendStatus(400);
      if (!result.error && ['capture_mismatch', 'capture_conflict', 'adjustment_mismatch', 'adjustment_conflict'].includes(result.data)) {
        return res.sendStatus(409);
      }
    } catch { /* Return a retryable provider response. */ }
    return res.sendStatus(503);
  });

  return router;
}

module.exports = { createRegionalCaptureWebhook };
