const assert = require('node:assert/strict');
const express = require('express');
const supabase = require('@supabase/supabase-js');

supabase.createClient = () => db;
const billing = require('../services/subscriptionBilling.service');
const walletRecharge = require('../services/walletRecharge.service');
const renewalMandate = require('../services/renewalMandate.service');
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
const recharge = {
  id: '22c5d9b1-8ebb-4a60-b839-27d8d2caeedf', brand_id: 'fixture', owner_user_id: 'payer',
  provider_order_id: 'order_fixture', status: 'order_created', currency: 'INR',
  net_paise: 10000, tax_paise: 1800, total_paise: 11800
};
const rows = {
  billing_mandate_replacements: renewal,
  billing_subscription_payments: period,
  ai_spending_policies: { daily_cap_subpaise: null, cycle_cap_subpaise: null, business_timezone: 'Asia/Kolkata' }
};
let workspaceOwner = 'payer';
let pendingRead;
let roleError;
const capActors = [];
const cancellationActors = [];
const reconciliations = [];
const replacementRefreshes = [];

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
        if (table === 'ai_wallet_recharges') {
          const authorized = filters.get('workspace.claim.owner_user_id') === workspaceOwner
            && filters.get('workspace.is_active') === true;
          row = filters.get('brand_id') === recharge.brand_id && filters.get('id') === recharge.id && authorized ? recharge : null;
        }
        return read(table, row).then(resolve, reject);
      }
    };
  },
  async rpc(name, args) {
    if (name === 'workspace_team_role') return Promise.resolve({
      data: args.p_brand_id === 'fixture' && args.p_user_id === workspaceOwner ? 'owner' : null,
      error: roleError
    });
    if (name === 'read_wallet_summary_snapshot') {
      assert.deepEqual(args,{p_brand:'fixture',p_actor:workspaceOwner,p_team_scope:true});
      return read(name,{balance:{availableSubpaise:'125000000',reservedSubpaise:'0'}});
    }
    if (name === 'read_wallet_usage_analytics') {
      assert.deepEqual(args, {
        p_brand: 'fixture', p_actor: workspaceOwner, p_from: '2026-12-06', p_to: '2026-12-07', p_team_scope: true
      });
      return read(name, { totalTokens: '12' });
    }
    if (name === 'update_workspace_owner_spending_caps') {
      await read(name);
      if (args.p_brand !== 'fixture' || args.p_actor !== workspaceOwner) return { data: null, error: null };
      capActors.push(args.p_actor);
      rows.ai_spending_policies = { brand_id: args.p_brand, daily_cap_subpaise: args.p_daily,
        cycle_cap_subpaise: args.p_cycle, business_timezone: args.p_timezone, updated_at: period.period_start };
      return read('spending_caps_write_response', rows.ai_spending_policies);
    }
    if (name === 'request_workspace_owner_subscription_cancellation') {
      await read(name);
      if (args.p_brand !== subscription.brand_id || args.p_actor !== workspaceOwner) return { data: null, error: null };
      cancellationActors.push(args.p_actor);
      subscription.cancel_requested_at ||= period.period_start;
      return { data: { ...subscription }, error: null };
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
billing.reconcile = async snapshot => {
  reconciliations.push({ id: snapshot.id, payer: snapshot.owner_user_id });
  return (await read('subscription_reconcile', snapshot)).data;
};
renewalMandate.refreshProviderReplacement = async target => {
  replacementRefreshes.push(target);
  return null;
};
walletRecharge.enabledForBrand = brand => brand === recharge.brand_id;
walletRecharge.dependencies = () => ({
  db,
  gateway: {
    async order(id) {
      assert.equal(id, recharge.provider_order_id);
      return (await read('recharge_provider_order', {
        id, receipt: recharge.id, amount: recharge.total_paise, currency: recharge.currency, attempts: 0, status: 'created'
      })).data;
    },
    async paymentsForOrder(id) {
      assert.equal(id, recharge.provider_order_id);
      return [];
    }
  }
});

(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test', WORKSPACE_TEAM_STAGING_ENABLED: 'true', BILLING_TEST_ENABLED: 'true',
    WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED: 'true', WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND: 'other-workspace',
    WALLET_RECHARGE_TAX_BPS: '1800',
    AI_TRIAL_METERING_ENABLED: 'true', SUPABASE_URL: 'http://127.0.0.1:54321',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture'
  });
  delete process.env.AI_FUNDED_USAGE_ENABLED;
  const app = express();
  app.use(express.json());
  app.set('trust proxy', 'loopback');
  app.use((req, _res, next) => {
    req.auth = { userId: req.get('x-test-user') || 'payer', sessionType: 'clerk' };
    next();
  });
  app.use('/subscriptions', require('../routes/subscriptions.routes'));
  app.use('/wallet', require('../routes/walletRead.routes'));
  app.use('/wallet', require('../routes/walletRecharge.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const rechargeQuotePath = '/wallet/fixture/quote?netPaise=10000';
  const saveCaps = (actor, daily) => fetch(url + '/subscriptions/fixture/spending-caps', {
    method: 'PUT', headers: { 'x-test-user': actor, 'content-type': 'application/json' },
    body: JSON.stringify({ dailyCapSubpaise: daily, cycleCapSubpaise: 1234567, businessTimezone: 'Asia/Kolkata' }),
    signal: AbortSignal.timeout(5000)
  });
  const subscriptionAction = (actor, action) => fetch(url + '/subscriptions/fixture/' + action, {
    method: 'POST', headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.64' },
    signal: AbortSignal.timeout(5000)
  });

  const cases = [
    ['/subscriptions/fixture', 'billing_subscriptions', ['subscription', 'amount'], 99900],
    ['/subscriptions/fixture/renewal', 'billing_mandate_replacements', ['renewal', 'providerSubscriptionId'], 'sub_replacement'],
    ['/subscriptions/fixture/plan-change-quote?targetPlanId=standard-test-v1', 'billing_subscription_payments', ['quote', 'currency'], 'INR'],
    ['/subscriptions/fixture/spending-caps', 'ai_spending_policies', ['spendingCaps', 'business_timezone'], 'Asia/Kolkata'],
    ['/wallet/fixture/summary', 'read_wallet_summary_snapshot', ['wallet', 'balance', 'availableSubpaise'], '125000000'],
    ['/wallet/fixture/analytics?from=2026-12-06&to=2026-12-07', 'read_wallet_usage_analytics', ['analytics', 'totalTokens'], '12'],
    [`/wallet/fixture/recharges/${recharge.id}`, 'recharge_provider_order', ['recharge', 'status'], 'order_created'],
    [rechargeQuotePath, 'billing_subscriptions', ['quote', 'totalPaise'], 11800],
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
      if (name !== 'provider_invoice' && path !== rechargeQuotePath) {
        const successor = await fetch(url + path, { headers: { ...headers, 'x-test-user': 'successor' } });
        assert.equal(successor.status, 200, path);
        assert.equal(fields.reduce((object, key) => object?.[key], await successor.json()), expected, path);
      }
    }

    workspaceOwner = 'payer';
    pendingRead = { name: 'read_wallet_summary_snapshot', entered: Promise.withResolvers(), release: Promise.withResolvers() };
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
    assert.equal(recharge.owner_user_id, 'payer');
    console.log('PASS current owner fence on billing and wallet reads, including recharge quotes and provider status, plus successor access.');

    roleError = undefined;
    for (const [pause, expectedActors] of [
      ['update_workspace_owner_spending_caps', []], ['spending_caps_write_response', ['payer']]
    ]) {
      workspaceOwner = 'payer';
      pendingRead = { name: pause, entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const response = saveCaps('payer', 42);
      try {
        await Promise.race([pendingRead.entered.promise, response.then(completed => {
          throw new Error(`Spending-cap request completed with HTTP ${completed.status} before ${pause}.`);
        })]);
        workspaceOwner = 'successor';
      } finally {
        pendingRead.release.resolve();
        pendingRead = null;
      }
      const denied = await response;
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await denied.json(), { error: 'workspace_access_denied' });
      assert.deepEqual(capActors, expectedActors);
    }

    const saved = await saveCaps('successor', 0);
    assert.equal(saved.status, 200);
    assert.equal(saved.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual((await saved.json()).spendingCaps, {
      daily_cap_subpaise: 0, cycle_cap_subpaise: 1234567, business_timezone: 'Asia/Kolkata', updated_at: period.period_start
    });
    assert.equal(subscription.owner_user_id, 'payer');
    assert.deepEqual(capActors, ['payer', 'successor']);
    console.log('PASS spending caps follow the current workspace owner outside the transfer scope and conceal a revoked response.');

    for (const [action, pause, expectedReconciliations] of [
      ['refresh', 'billing_subscriptions', 0], ['refresh', 'subscription_reconcile', 1],
      ['cancel', 'request_workspace_owner_subscription_cancellation', 1]
    ]) {
      workspaceOwner = 'payer';
      pendingRead = { name: pause, entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const response = subscriptionAction('payer', action);
      try {
        await Promise.race([pendingRead.entered.promise, response.then(completed => {
          throw new Error(`Subscription ${action} completed with HTTP ${completed.status} before ${pause}.`);
        })]);
        workspaceOwner = 'successor';
      } finally {
        pendingRead.release.resolve();
        pendingRead = null;
      }
      const denied = await response;
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await denied.json(), { error: 'workspace_access_denied' });
      assert.equal(reconciliations.length, expectedReconciliations);
      assert.deepEqual(cancellationActors, []);
      assert.deepEqual(replacementRefreshes, []);
    }

    const refreshed = await subscriptionAction('successor', 'refresh');
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.headers.get('cache-control'), 'private, no-store');
    assert.equal((await refreshed.json()).subscription.id, subscription.id);
    const cancelled = await subscriptionAction('successor', 'cancel');
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.headers.get('cache-control'), 'private, no-store');
    const cancellation = (await cancelled.json()).subscription;
    assert.equal(cancellation.cancelRequested, true);
    assert.equal(cancellation.cancelled, false);
    assert.equal(subscription.cancel_requested_at, period.period_start);
    assert.deepEqual(cancellationActors, ['successor']);
    assert.deepEqual(replacementRefreshes, [{ subscriptionId: subscription.id, replacementId: renewal.id }]);
    assert.deepEqual(reconciliations, Array.from({ length: 3 }, () => ({ id: subscription.id, payer: 'payer' })));
    console.log('PASS subscription refresh and cancellation follow the current owner while preserving historical mandate and payer binding.');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
