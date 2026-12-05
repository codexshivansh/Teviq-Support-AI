const assert = require('node:assert/strict');
const express = require('express');
const metadata = require('../services/clerkMetadata.service');
const service = require('../services/subscriptionBilling.service');

metadata.getUserPublicMetadata = async () => ({ brandId: 'client' });
const subscription = { id: 'subscription-1', brand_id: 'client', owner_user_id: 'owner', currency: 'INR', provider_subscription_id: 'sub_paid' };
const payment = {
  subscription_id: 'subscription-1', payment_id: 'pay_paid', invoice_id: 'inv_paid', provider_subscription_id: 'sub_paid', amount_paise: 249900,
  period_start: '2026-11-20T00:00:00.000Z', period_end: '2026-12-20T00:00:00.000Z',
  created_at: '2026-11-20T00:01:00.000Z'
};
let payments = [payment];
const db = {
  from(table) {
    const filters = [];
    const query = {
      select() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      maybeSingle() { return this; },
      order() { return this; },
      limit() { return this; },
      then(resolve) {
        const rows = table === 'billing_subscriptions' ? [subscription] : table === 'billing_subscription_payments' ? payments : [];
        const matches = rows.filter(row => filters.every(([key, value]) => row[key] === value));
        return Promise.resolve({ data: table === 'billing_subscriptions' ? matches[0] || null : matches, error: null }).then(resolve);
      }
    };
    return query;
  }
};
let providerInvoices = [{ id: 'inv_paid', subscription_id: 'sub_paid', payment_id: 'pay_paid', status: 'paid', amount: 249900, amount_paid: 249900, currency: 'INR', billing_start: Date.parse(payment.period_start) / 1000, billing_end: Date.parse(payment.period_end) / 1000, short_url: 'https://rzp.io/i/paid123' }];
let oldProviderInvoices = [];
let providerHistoryComplete = true;
service.dependencies = () => ({ db, gateway: { invoices: async id => ({ items: id === 'sub_old' ? oldProviderInvoices : providerInvoices, complete: id === 'sub_old' || providerHistoryComplete }) } });

(async () => {
  process.env.NODE_ENV = 'test';
  process.env.BILLING_TEST_ENABLED = 'true';
  process.env.AI_TRIAL_METERING_ENABLED = 'true';
  const app = express();
  app.use((req, res, next) => { req.auth = { userId: req.get('x-test-user') || 'owner' }; next(); });
  app.use('/subscriptions', require('../routes/subscriptions.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/client/payments`;
  try {
    const owner = await (await fetch(url)).json();
    assert.deepEqual(owner, { payments: [{
      invoiceId: 'inv_paid', amount: 249900, currency: 'INR',
      periodStart: payment.period_start, periodEnd: payment.period_end, verifiedAt: payment.created_at,
      invoiceUrl: 'https://rzp.io/i/paid123'
    }] });
    payments = [payment, { ...payment, payment_id: 'pay_old', invoice_id: 'inv_old', provider_subscription_id: 'sub_old', created_at: '2026-10-20T00:01:00.000Z' }];
    oldProviderInvoices = [{ ...providerInvoices[0], id: 'inv_old', subscription_id: 'sub_old', payment_id: 'pay_old', short_url: 'https://rzp.io/i/old123' }];
    const withOldMandate = await (await fetch(url)).json();
    assert.equal(withOldMandate.payments[0].invoiceUrl, 'https://rzp.io/i/paid123');
    assert.equal(withOldMandate.payments[1].invoiceUrl, 'https://rzp.io/i/old123', 'historical invoice stays linked to its original mandate');
    providerHistoryComplete = false;
    const incomplete = await (await fetch(url)).json();
    assert.equal(incomplete.payments[0].invoiceUrl, null);
    assert.equal(incomplete.payments[1].invoiceUrl, 'https://rzp.io/i/old123');
    providerHistoryComplete = true;
    const verifiedInvoice = providerInvoices[0];
    providerInvoices = [{ ...verifiedInvoice, billing_end: verifiedInvoice.billing_end + 86400 }];
    const mismatchedPeriod = await (await fetch(url)).json();
    assert.equal(mismatchedPeriod.payments[0].invoiceUrl, null);
    assert.equal(mismatchedPeriod.payments[0].periodEnd, payment.period_end);
    assert.equal(mismatchedPeriod.payments[1].invoiceUrl, 'https://rzp.io/i/old123');
    providerInvoices = [verifiedInvoice];
    providerInvoices = [{ ...providerInvoices[0], payment_id: 'pay_other', short_url: 'https://evil.example/receipt' }];
    assert.equal((await (await fetch(url)).json()).payments[0].invoiceUrl, null);
    providerInvoices = [];
    assert.equal((await (await fetch(url)).json()).payments[0].invoiceUrl, null);
    assert.deepEqual(await (await fetch(url, { headers: { 'x-test-user': 'other' } })).json(), { payments: [] });
    assert.equal((await fetch(url.replace('/client/', '/other/'))).status, 403);
    process.env.BILLING_TEST_ENABLED = 'false';
    assert.equal((await fetch(url)).status, 503);
    console.log('PASS verified payment history is owner-scoped and test-gated');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
