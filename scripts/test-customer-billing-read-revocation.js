const assert = require('node:assert/strict');
const express = require('express');
const supabase = require('@supabase/supabase-js');

supabase.createClient = () => db;
const billing = require('../services/subscriptionBilling.service');
const now = Date.now();
const day = 86400000;
const period = {
  payment_id: 'pay_fixture',
  period_start: new Date(now - day).toISOString(),
  period_end: new Date(now + day).toISOString(),
  amount_paise: 99900
};
const subscription = {
  id: 'local', brand_id: 'fixture', owner_user_id: 'payer', currency: 'INR',
  plan_version: 'starter-test-v1', amount_paise: 99900, provider_status: 'active',
  provider_subscription_id: 'sub_fixture', provider_plan_id: 'plan_fixture',
  access_started_at: period.period_start, trial_ends_at: period.period_start,
  paid_until: period.period_end
};
const renewal = {
  id: 'replacement', provider_status: 'created', provider_subscription_id: 'sub_replacement',
  scheduled_start_at: period.period_end, plan_version: 'starter-test-v1'
};
const rows = {
  billing_mandate_replacements: renewal,
  billing_subscription_payments: period,
  ai_credit_accounts: { available_subpaise: '125000000', reserved_subpaise: '0' },
  ai_spending_policies: { daily_cap_subpaise: null, cycle_cap_subpaise: null, business_timezone: 'Asia/Kolkata' }
};
let workspaceOwner = 'payer';
let pendingRead;
let roleError;

async function read(name, data) {
  if (pendingRead?.name === name) {
    pendingRead.entered.resolve();
    await pendingRead.release.promise;
  }
  return { data, error: null };
}

const db = {
  from(table) {
    const filters = new Map();
    return {
      select() { return this; },
      eq(key, value) { filters.set(key, value); return this; },
      order() { return this; },
      limit() { return this; },
      lte() { return this; },
      gt() { return this; },
      is() { return this; },
      maybeSingle() { return this; },
      then(resolve, reject) {
        const ownerFilter = filters.get('workspace.claim.owner_user_id');
        let row = rows[table] ?? null;
        if (table === 'billing_subscriptions') {
          const authorized = ownerFilter === undefined
            ? filters.get('owner_user_id') === subscription.owner_user_id
            : ownerFilter === workspaceOwner && filters.get('workspace.is_active') === true;
          row = filters.get('brand_id') === 'fixture' && authorized ? { ...subscription } : null;
        }
        if (table === 'ai_wallet_recharges' && !filters.has('review_required')) row = [];
        return read(table, row).then(resolve, reject);
      }
    };
  },
  rpc(name, args) {
    if (name === 'workspace_team_role') return Promise.resolve({
      data: args.p_brand_id === 'fixture' && args.p_user_id === workspaceOwner ? 'owner' : null,
      error: roleError
    });
    if (name === 'recent_wallet_usage_alerts') {
      assert.equal(args.p_owner, 'payer', 'Wallet history retains the historical payer.');
      return Promise.resolve({ data: [], error: null });
    }
    if (name === 'read_wallet_usage_analytics') {
      assert.deepEqual(args, {
        p_brand: 'fixture', p_actor: workspaceOwner, p_from: '2026-12-06', p_to: '2026-12-07', p_team_scope: true
      });
      return read(name, { totalTokens: '12' });
    }
    throw new Error('Unexpected database operation: ' + name);
  }
};

const recoveryUrl = 'https://rzp.io/rzp/fixture123';
billing.dependencies = () => ({
  db,
  gateway: {
    async get(id) {
      assert.equal(id, subscription.provider_subscription_id);
      const response = await read('provider_invoice', {
        id, plan_id: subscription.provider_plan_id, quantity: 1,
        start_at: Date.parse(subscription.trial_ends_at) / 1000, status: 'pending', short_url: recoveryUrl
      });
      return response.data;
    }
  }
});

(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test', WORKSPACE_TEAM_STAGING_ENABLED: 'true', BILLING_TEST_ENABLED: 'true',
    AI_TRIAL_METERING_ENABLED: 'true', SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture'
  });
  delete process.env.AI_FUNDED_USAGE_ENABLED;
  const app = express();
  app.set('trust proxy', 'loopback');
  app.use((req, _res, next) => {
    req.auth = { userId: req.get('x-test-user') || 'payer', sessionType: 'clerk' };
    next();
  });
  app.use('/subscriptions', require('../routes/subscriptions.routes'));
  app.use('/wallet', require('../routes/walletRead.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  const cases = [
    ['/subscriptions/fixture', 'billing_subscriptions', ['subscription', 'amount'], 99900],
    ['/subscriptions/fixture/renewal', 'billing_mandate_replacements', ['renewal', 'providerSubscriptionId'], 'sub_replacement'],
    ['/subscriptions/fixture/plan-change-quote?targetPlanId=standard-test-v1', 'billing_subscription_payments', ['quote', 'currency'], 'INR'],
    ['/subscriptions/fixture/spending-caps', 'ai_spending_policies', ['spendingCaps', 'business_timezone'], 'Asia/Kolkata'],
    ['/wallet/fixture/summary', 'ai_credit_accounts', ['wallet', 'balance', 'availableSubpaise'], '125000000'],
    ['/wallet/fixture/analytics?from=2026-12-06&to=2026-12-07', 'read_wallet_usage_analytics', ['analytics', 'totalTokens'], '12'],
    ['/subscriptions/fixture/renewal/recovery', 'provider_invoice', ['checkoutUrl'], recoveryUrl]
  ];
  try {
    for (const [index, [path, name, fields, expected]] of cases.entries()) {
      const headers = { 'x-forwarded-for': '192.0.2.' + (20 + index) };
      workspaceOwner = 'payer';
      if (name === 'provider_invoice') {
        subscription.paid_until = period.period_start;
        subscription.provider_status = 'pending';
      }
      const eligible = await fetch(url + path, { headers });
      assert.equal(eligible.status, 200, path);
      assert.equal(eligible.headers.get('cache-control'), 'private, no-store');
      assert.equal(fields.reduce((object, key) => object?.[key], await eligible.json()), expected, path);

      pendingRead = { name, entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const response = fetch(url + path, { headers, signal: AbortSignal.timeout(5000) });
      try {
        await Promise.race([pendingRead.entered.promise, response.then(completed => {
          throw new Error(`${path} completed with HTTP ${completed.status} before its controlled read.`);
        })]);
        workspaceOwner = 'successor';
      } finally {
        pendingRead.release.resolve();
        pendingRead = null;
      }
      const denied = await response;
      assert.equal(denied.status, 403, path);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await denied.json(), { error: 'workspace_access_denied' });
      if (name !== 'provider_invoice') {
        const successor = await fetch(url + path, { headers: { ...headers, 'x-test-user': 'successor' } });
        assert.equal(successor.status, 200, path);
        assert.equal(fields.reduce((object, key) => object?.[key], await successor.json()), expected, path);
      }
    }

    workspaceOwner = 'payer';
    pendingRead = { name: 'ai_credit_accounts', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const unreadableOwner = fetch(url + '/wallet/fixture/summary', { signal: AbortSignal.timeout(5000) });
    try {
      await Promise.race([pendingRead.entered.promise, unreadableOwner.then(() => {
        throw new Error('The wallet returned before its controlled read.');
      })]);
      roleError = new Error('Workspace authority database unavailable.');
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    const unavailable = await unreadableOwner;
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { message: 'Could not load wallet summary.' });
    console.log('PASS current owner fence on seven in-flight billing and wallet reads, successor access and failed authority read.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
