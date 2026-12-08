const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const express = require('express');
const billing = require('../services/subscriptionBilling.service');
const renewal = require('../services/renewalMandate.service');

let refreshed = 0;
const receipts = new Map();
let receiptWriteFails = false;
let reviewRequired = false;
let renewalChargeReviewRequired = false;
let refundReviewRequired = false;
let oldStatus = 'completed';
let oldWasCancelled = false;
let oldRemoteDeltaSeconds = 0;
let oldRefundedPaise = 0;
let oldInvoiceRecorded = true;
let currentMandate = 'sub_replacement';
let completeHistory = true;
let archivedInvoiceAmount = 500;
const archivedEnd = '2026-11-20T00:00:00Z';
const oldPeriodEnd = '2026-12-20T00:00:00Z';
const oldInvoice = {
  id: 'inv_old', subscription_id: 'sub_old', status: 'paid', amount: 99900, currency: 'INR',
  payment_id: 'pay_old', order_id: 'order_old', amount_paid: 99900,
  billing_start: Date.parse(archivedEnd)/1000, billing_end: Date.parse(oldPeriodEnd)/1000
};
const authorizationInvoice = (id, amount=500, suffix='auth') => ({
  id: 'inv_'+suffix, subscription_id: id, status: 'paid', amount, currency:'INR',
  payment_id:'pay_'+suffix, order_id:'order_'+suffix
});
const db = {
  from(table) {
    const filters = [];
    let updating = null;
    let closedOnly = false;
    return {
      async upsert(row, options) {
        assert.equal(table, 'billing_subscription_webhook_receipts');
        assert.deepEqual(options, { onConflict: 'body_sha256', ignoreDuplicates: true });
        assert.deepEqual(Object.keys(row).sort(),
          ['body_sha256', 'event_type', 'provider_event_id', 'provider_subscription_id']);
        assert.match(row.body_sha256, /^[0-9a-f]{64}$/);
        if (receiptWriteFails) return { error: new Error('receipt storage failed') };
        if (!receipts.has(row.body_sha256)) receipts.set(row.body_sha256, row);
        return { error: null };
      },
      select() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      is() { return this; },
      not(field) { if(field==='closed_at')closedOnly=true; return this; },
      order() { return this; },
      limit() { return this; },
      update(patch) { updating = patch; return this; },
      maybeSingle() { return this; },
      single() { return this; },
      then(resolve) {
        const has = (key, value) => filters.some(([field, expected]) => field === key && expected === value);
        let data = null;
        if (table === 'billing_mandate_replacements' && has('provider_subscription_id', 'sub_replacement')) data = { subscription_id: 'local' };
        if (table === 'billing_mandate_replacements' && has('old_provider_subscription_id', 'sub_old')) data = {
          subscription_id: 'local', provider_plan_id:'plan_fixture',
          previous_cancelled_at:oldWasCancelled ? archivedEnd : null
        };
        if (table === 'billing_mandate_replacements' && has('provider_subscription_id', 'sub_closed') && closedOnly) {
          data = {subscription_id:'local',provider_plan_id:'plan_fixture',scheduled_start_at:archivedEnd};
        }
        if (table === 'billing_subscription_attempt_archive' && has('provider_subscription_id', 'sub_archived')) {
          data = {subscription_id:'local',trial_ends_at:archivedEnd};
        }
        if (table === 'billing_subscriptions' && has('id', 'local')) {
          if (updating?.review_required) reviewRequired = true;
          if (updating?.renewal_charge_review_required) renewalChargeReviewRequired = true;
          if (updating?.subscription_refund_review_required) refundReviewRequired = true;
          data = { id: 'local', brand_id: 'client', owner_user_id: 'owner', provider_subscription_id: currentMandate, provider_plan_id: 'plan_fixture', amount_paise:99900, currency:'INR', trial_ends_at:archivedEnd };
        }
        if (table === 'billing_subscription_payments') data = oldInvoiceRecorded && has('provider_subscription_id','sub_old') ? [{
          invoice_id:oldInvoice.id,payment_id:oldInvoice.payment_id,provider_subscription_id:'sub_old',
          amount_paise:oldInvoice.amount,period_start:archivedEnd,period_end:oldPeriodEnd
        }] : [];
        return Promise.resolve({ data, error: null }).then(resolve);
      },
    };
  },
};
const gateway = {
  get: async id => ['sub_archived','sub_closed'].includes(id)
    ? {id,status:'cancelled',plan_id:'plan_fixture',quantity:1,start_at:Date.parse(archivedEnd)/1000}
    : {id,status:oldStatus,plan_id:'plan_fixture',quantity:1,start_at:Date.parse(archivedEnd)/1000+oldRemoteDeltaSeconds},
  invoices: async id => ({
    items: ['sub_archived','sub_closed'].includes(id)
      ? [authorizationInvoice(id,archivedInvoiceAmount,'archived')]
      : [oldInvoice,authorizationInvoice(id)],
    complete: completeHistory
  }),
  payment: async id => {
    const invoice = id==='pay_old' ? oldInvoice
      : id==='pay_archived' ? authorizationInvoice('sub_archived',archivedInvoiceAmount,'archived')
      : authorizationInvoice('sub_old');
    return {id,invoice_id:invoice.id,order_id:invoice.order_id,amount:invoice.amount,currency:'INR',status:'captured',
      amount_refunded:id==='pay_old' ? oldRefundedPaise : 0};
  },
};
billing.dependencies = () => ({ db, gateway });
renewal.refresh = async ({ brandId, userId }) => {
  assert.equal(brandId, 'client');
  assert.equal(userId, 'owner');
  refreshed++;
};

(async () => {
  process.env.NODE_ENV = 'test';
  process.env.BILLING_TEST_ENABLED = 'true';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'synthetic-renewal-webhook-secret';
  const app = express();
  app.use(express.json({ verify: (req, _res, body) => { req.rawBody = body; } }));
  app.use('/billing-webhook', require('../routes/billingWebhook.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = 'http://127.0.0.1:' + server.address().port + '/billing-webhook';
  const post = (id, signed, eventId) => {
    const body = JSON.stringify({ event: 'subscription.authenticated', payload: { subscription: { entity: { id } } } });
    const headers = { 'Content-Type': 'application/json' };
    if (eventId) headers['x-razorpay-event-id'] = eventId;
    if (signed) headers['x-razorpay-signature'] = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
    return fetch(url, { method: 'POST', headers, body });
  };
  try {
    assert.equal((await post('sub_replacement', false)).status, 401);
    assert.equal(refreshed, 0);
    assert.equal(receipts.size, 0);
    assert.equal((await post('sub_replacement', true, 'event_original')).status, 200);
    assert.equal(refreshed, 1);
    assert.equal(receipts.size, 1);
    assert.equal([...receipts.values()][0].provider_event_id, 'event_original');
    assert.equal((await post('sub_replacement', true, 'event_header_changed')).status, 200);
    assert.equal(refreshed, 2);
    assert.equal(receipts.size, 1);
    assert.equal([...receipts.values()][0].provider_event_id, 'event_original');
    receiptWriteFails = true;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(receipts.size, 1);
    receiptWriteFails = false;
    assert.equal((await post('sub_old', true)).status, 200);
    assert.equal(reviewRequired, false);
    currentMandate = 'sub_secondrenewal';
    assert.equal((await post('sub_old', true)).status, 200);
    completeHistory = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired, false);
    completeHistory = true;
    oldInvoiceRecorded = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired, true, 'a late old-mandate charge must enter operator review');
    reviewRequired = false;
    oldStatus = 'cancelled';
    assert.equal((await post('sub_old', true)).status, 503,'provider cancellation must match the recorded predecessor');
    oldWasCancelled = true;
    oldInvoiceRecorded = true;
    oldRemoteDeltaSeconds = 1;
    assert.equal((await post('sub_old', true)).status, 503,'provider mandate start must match the old local anchor');
    oldRemoteDeltaSeconds = 0;
    assert.equal((await post('sub_old', true)).status, 200,'verified replay belongs to the cancelled predecessor');
    oldInvoiceRecorded = false;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(renewalChargeReviewRequired,true);
    assert.equal(reviewRequired,false,'a new charge on a cancelled predecessor must preserve verified paid access');
    oldInvoiceRecorded = true;
    oldRefundedPaise = 100;
    assert.equal((await post('sub_old', true)).status, 200);
    assert.equal(refundReviewRequired,true,'a matched partial refund enters dedicated review');
    assert.equal(reviewRequired,false,'a matched partial refund preserves verified paid access');
    oldRefundedPaise = oldInvoice.amount;
    assert.equal((await post('sub_old', true)).status, 503);
    assert.equal(reviewRequired,true,'a full refund retains the existing financial review behavior');

    reviewRequired = false;
    currentMandate = null;
    assert.equal((await post('sub_archived', true)).status, 200);
    assert.equal(reviewRequired, false);
    archivedInvoiceAmount = 99900;
    assert.equal((await post('sub_archived', true)).status, 503);
    assert.equal(reviewRequired, true, 'a recurring charge on an archived retry must enter review');
    reviewRequired = false;
    archivedInvoiceAmount = 500;
    assert.equal((await post('sub_closed', true)).status, 200);
    assert.equal(reviewRequired, false);
    archivedInvoiceAmount = 99900;
    assert.equal((await post('sub_closed', true)).status, 503);
    assert.equal(reviewRequired, true, 'a recurring charge on a closed replacement must enter review');
    assert.equal(refreshed, 2, 'closed mandates must not run renewal activation');
    console.log('PASS signed replacement and historical mandate webhook checks');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
