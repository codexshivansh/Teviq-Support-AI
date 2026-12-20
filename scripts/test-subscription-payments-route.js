const assert = require('node:assert/strict');
const express = require('express');
const supabase = require('@supabase/supabase-js');
supabase.createClient = () => db;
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
let workspaceOwner = 'owner';
let workspaceActive = true;
let hasSubscription = true;
const db = {
  rpc(name, args) {
    assert.equal(name, 'workspace_team_role');
    return Promise.resolve({
      data: workspaceActive && args.p_brand_id === 'client' && args.p_user_id === workspaceOwner ? 'owner' : null,
      error: null
    });
  },
  from(table) {
    const filters = [];
    let single = false;
    const query = {
      select() { return this; },
      eq(key, value) { filters.push([key, value]); return this; },
      maybeSingle() { single = true; return this; },
      order() { return this; },
      limit() { return this; },
      then(resolve) {
        const rows = table === 'billing_subscriptions' && hasSubscription ? [subscription] : table === 'billing_subscription_payments' ? payments : [];
        const matches = rows.filter(row => filters.every(([key, value]) => {
          if (key === 'workspace.is_active') return value === workspaceActive;
          if (key === 'workspace.claim.owner_user_id') return value === workspaceOwner;
          return row[key] === value;
        }));
        return Promise.resolve({ data: single ? matches[0] || null : matches, error: null }).then(resolve);
      }
    };
    return query;
  }
};
let providerInvoices = [{ id: 'inv_paid', subscription_id: 'sub_paid', payment_id: 'pay_paid', status: 'paid', amount: 249900, amount_paid: 249900, currency: 'INR', billing_start: Date.parse(payment.period_start) / 1000, billing_end: Date.parse(payment.period_end) / 1000, short_url: 'https://rzp.io/i/paid123' }];
let oldProviderInvoices = [];
let providerHistoryComplete = true;
let pendingProvider;
let requestedInvoices = [];
service.dependencies = () => ({
  db, gateway: { invoices: async id => {
    if (pendingProvider) {
      pendingProvider.entered.resolve();
      await pendingProvider.release.promise;
    }
    return { items: id === 'sub_old' ? oldProviderInvoices : providerInvoices, complete: id === 'sub_old' || providerHistoryComplete };
  }, invoice: async id => {
    requestedInvoices.push(id);
    const invoice = providerInvoices.find(row => row.id === id) || oldProviderInvoices.find(row => row.id === id);
    if (pendingProvider) {
      pendingProvider.entered.resolve();
      await pendingProvider.release.promise;
    }
    if (!invoice) throw Object.assign(new Error('gateway_unavailable'), { httpStatus: 404 });
    return invoice;
  } }
});

(async () => {
  process.env.NODE_ENV = 'test';
  process.env.BILLING_TEST_ENABLED = 'true';
  process.env.AI_TRIAL_METERING_ENABLED = 'true';
  const app = express();
  app.use((req, res, next) => { req.auth = { userId: req.get('x-test-user') || 'owner', sessionType: 'clerk' }; next(); });
  app.use('/subscriptions', require('../routes/subscriptions.routes'));
  app.use('/wallet', require('../routes/walletRead.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/subscriptions/client/payments`;
  try {
    const original = await fetch(url);
    assert.equal(original.headers.get('cache-control'), 'no-store');
    const owner = await original.json();
    assert.deepEqual(owner, { payments: [{
      invoiceId: 'inv_paid', amount: 249900, currency: 'INR',
      periodStart: payment.period_start, periodEnd: payment.period_end, verifiedAt: payment.created_at,
      invoiceUrl: 'https://rzp.io/i/paid123'
    }] });
    payments = [payment, { ...payment, payment_id: 'pay_old', invoice_id: 'inv_old', provider_subscription_id: 'sub_old', created_at: '2026-10-20T00:01:00.000Z' }];
    const historicalUrl = 'https://rzp.io/rzp/old123';
    oldProviderInvoices = [{ ...providerInvoices[0], id: 'inv_old', subscription_id: 'sub_old', payment_id: 'pay_old', short_url: historicalUrl }];
    const withOldMandate = await (await fetch(url)).json();
    assert.equal(withOldMandate.payments[0].invoiceUrl, 'https://rzp.io/i/paid123');
    assert.equal(withOldMandate.payments[1].invoiceUrl, historicalUrl, 'historical invoice stays linked to its original mandate');
    providerHistoryComplete = false;
    const incomplete = await (await fetch(url)).json();
    assert.equal(incomplete.payments[0].invoiceUrl, null);
    assert.equal(incomplete.payments[1].invoiceUrl, historicalUrl);
    providerHistoryComplete = true;
    const verifiedInvoice = providerInvoices[0];
    providerInvoices = [{ ...verifiedInvoice, billing_end: verifiedInvoice.billing_end + 86400 }];
    const mismatchedPeriod = await (await fetch(url)).json();
    assert.equal(mismatchedPeriod.payments[0].invoiceUrl, null);
    assert.equal(mismatchedPeriod.payments[0].periodEnd, payment.period_end);
    assert.equal(mismatchedPeriod.payments[1].invoiceUrl, historicalUrl);
    providerInvoices = [{ ...verifiedInvoice, payment_id: 'pay_other' }];
    assert.equal((await (await fetch(url)).json()).payments[0].invoiceUrl, null);
    for (const shortUrl of ['https://rzp.io:444/rzp/paid123', 'https://rzp.io.example/rzp/paid123',
      'https://rzp.io/rzp/paid123?next=untrusted', 'https://rzp.io/redirect/paid123']) {
      providerInvoices = [{ ...verifiedInvoice, short_url: shortUrl }];
      assert.equal((await (await fetch(url)).json()).payments[0].invoiceUrl, null);
    }
    providerInvoices = [];
    assert.equal((await (await fetch(url)).json()).payments[0].invoiceUrl, null);
    assert.deepEqual(await (await fetch(url, { headers: { 'x-test-user': 'other' } })).json(), { payments: [] });
    assert.equal((await fetch(url.replace('/client/', '/other/'))).status, 403);

    process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
    process.env.SUPABASE_URL = 'http://127.0.0.1:54321';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture';
    payments = [payment];
    providerInvoices = [verifiedInvoice];
    pendingProvider = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const inFlight = fetch(url, { signal: AbortSignal.timeout(10000) });
    try {
      await Promise.race([pendingProvider.entered.promise, inFlight.then(response => {
        throw new Error(`History returned HTTP ${response.status} before provider verification.`);
      })]);
      workspaceOwner = 'successor';
    } finally {
      pendingProvider.release.resolve();
    }
    const revoked = await inFlight;
    pendingProvider = null;
    assert.equal(revoked.status, 403);
    assert.equal(revoked.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await revoked.json(), { error: 'workspace_access_denied' });

    const successor = await fetch(url, { headers: { 'x-test-user': 'successor' } });
    assert.equal(successor.status, 200);
    assert.equal(successor.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await successor.json(), owner);
    assert.equal(subscription.owner_user_id, 'owner', 'The payer identity remains historical.');
    assert.equal((await fetch(url)).status, 403);
    hasSubscription = false;
    const empty = await fetch(url, { headers: { 'x-test-user': 'successor' } });
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { payments: [] });

    const invoiceUrl = url.replace('/subscriptions/client/payments', '/wallet/client/credit-history/invoices/inv_paid');
    const invoiceRead = (actor='successor',path=invoiceUrl) => fetch(path,{headers:{'x-test-user':actor},signal:AbortSignal.timeout(5000)});
    assert.equal((await invoiceRead()).status, 503, 'invoice endpoint remains off outside the isolated credit-offer configuration');
    Object.assign(process.env, { NODE_ENV:'staging', CREDIT_BILLING_OFFER_TEST_ENABLED:'true',
      SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
      ISOLATED_TEST_SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',
      PRODUCTION_SUPABASE_URL:'https://apiqffvbwumuwgiutexr.supabase.co' });
    hasSubscription = true;
    assert.equal((await invoiceRead()).status, 404, 'legacy plans retain their existing receipt endpoint');
    subscription.plan_version = 'credit-subscription-inr-v1';
    assert.equal((await invoiceRead('owner')).status, 403);
    assert.equal((await invoiceRead('successor',invoiceUrl.replace('/client/','/foreign/'))).status, 403);
    assert.equal((await invoiceRead('successor',invoiceUrl.replace('inv_paid','inv_unknown'))).status, 404);
    assert.deepEqual(requestedInvoices, [], 'only a posted workspace invoice may reach the provider');
    const verified = await invoiceRead();
    assert.equal(verified.headers.get('cache-control'),'private, no-store');
    assert.deepEqual(await verified.json(), {url:'https://rzp.io/i/paid123'});
    assert.deepEqual(requestedInvoices, ['inv_paid']);
    providerInvoices = [{ ...verifiedInvoice, billing_start: verifiedInvoice.billing_start + 86400 }];
    assert.equal((await invoiceRead()).status, 404);
    providerInvoices = [{ ...verifiedInvoice, short_url:'https://rzp.io.example/i/paid123' }];
    assert.equal((await invoiceRead()).status, 404);
    providerInvoices = [verifiedInvoice];

    for (const change of ['scope','payment']) {
      requestedInvoices = [];
      pendingProvider = { entered:Promise.withResolvers(),release:Promise.withResolvers() };
      const read = invoiceRead();
      try {
        await Promise.race([pendingProvider.entered.promise,read.then(result => {
          throw new Error('Credit invoice returned before the provider verification completed: '+result.status);
        })]);
        if(change==='scope') workspaceOwner='owner';
        else payments = [{ ...payment, amount_paise:payment.amount_paise+1 }];
      } finally {
        pendingProvider.release.resolve();
      }
      const outdated=await read;
      assert.equal(outdated.status,change==='scope'?403:409);
      assert.doesNotMatch(await outdated.text(),/rzp\.io/);
      pendingProvider=null;
      workspaceOwner='successor';
      payments=[payment];
    }

    process.env.BILLING_TEST_ENABLED = 'false';
    assert.equal((await fetch(url)).status, 503);
    assert.equal((await invoiceRead()).status, 503);
    console.log('PASS verified payment history, historical mandate, and same-session ownership revocation during provider verification.');
    console.log('PASS scoped credit invoice read verifies exact evidence and conceals stale or foreign links.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
