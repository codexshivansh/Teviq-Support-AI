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
  scheduled_start_at: period.period_end, plan_version: 'starter-test-v1', provider_plan_id: 'plan_fixture'
};
const capChange = {
  requestId: 'db8fb14a-fc06-4743-bb1c-cac43f237f01', contractRequestId: 'a49c516f-f5ad-4126-8649-63f883716a02',
  expectedPolicyRequestId: null, dailyCapSubminor: '9007199254740993', cycleCapSubminor: '0', businessTimezone: 'America/Sao_Paulo'
};
let saveCapOutcome = 'recorded';
let capWrites = 0;
const regionalPayment = {
  currency: 'USD', netMinor: 1999, taxMinor: 100, totalMinor: 2099,
  periodStart: '2026-11-21T12:00:00.000Z', periodEnd: '2026-12-21T12:00:00.000Z', paidAt: '2026-11-21T12:00:00.000Z'
};
const regionalPrepaidBalance = {
  contractRequestId: '22c5d9b1-8ebb-4a60-b839-27d8d2caeedf', currency: 'USD',
  commercialVersion: 'credit-subscription-usd-v1', usagePriceVersion: 'credit-recharge-usd-v1',
  postedTokens: '9007199254740996', availableTokens: '9007199254740992', heldTokens: '1',
  consumedTokens: '1', adjustmentBlockedTokens: '1', reviewBlockedTokens: '1'
};
let regionalBalanceFixture = regionalPrepaidBalance;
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
let analyticsAllowed = true;
let pendingRead;
let roleError;
let activeRecoveryMandate;
let recoveryReads = 0;
const capActors = [];
const cancellationActors = [];
const reconciliations = [];
const replacementRefreshes = [];
const renewalClaims = [];
const renewalCreates = [];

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
    let patch;
    return {
      select() { return this; },
      eq(key, value) { filters.set(key, value); return this; },
      not(key, operator, value) { assert.equal(operator, 'is'); assert.equal(value, null); filters.set(key, 'required'); return this; },
      order() { return this; },
      limit() { return this; },
      is() { return this; },
      maybeSingle() { return this; },
      single() { return this; },
      update(value) { patch = value; return this; },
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
        if (table === 'billing_mandate_replacements' && filters.get('activated_at') === 'required') {
          assert.equal(filters.get('subscription_id'), subscription.id);
          assert.equal(filters.get('provider_subscription_id'), subscription.provider_subscription_id);
          row = activeRecoveryMandate;
        }
        if (table === 'billing_mandate_replacements' && patch) {
          assert.equal(filters.get('id'), renewal.id);
          if (Object.hasOwn(patch, 'provider_subscription_id')) {
            assert.equal(renewal.provider_subscription_id, null);
          } else {
            assert.equal(filters.get('provider_status'), renewal.provider_status);
          }
          Object.assign(renewal, patch);
        }
        return read(table, row).then(resolve, reject);
      }
    };
  },
  async rpc(name, args) {
    if (name === 'workspace_team_read_allowed') {
      assert.equal(args.p_permission, 'analytics.read');
      return { data: analyticsAllowed && args.p_brand_id === 'fixture' && args.p_user_id === 'manager' };
    }
    if (name === 'read_shared_workspace_credit_usage') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: 'manager', p_from: '2026-12-06', p_to: '2026-12-07' });
      return read(name, { consumedCredits: '0.159' });
    }
    if (name === 'workspace_team_role') return Promise.resolve({
      data: args.p_brand_id === 'fixture' && args.p_user_id === workspaceOwner ? 'owner' : null,
      error: roleError
    });
    if (name === 'read_owner_regional_spending_caps') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: 'payer' });
      return { data: { currency: 'USD', dailyCapSubminor: capChange.dailyCapSubminor, cycleCapSubminor: '0' } };
    }
    if (name === 'save_owner_regional_spending_caps') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: 'payer', p_request: capChange.requestId,
        p_contract: capChange.contractRequestId, p_expected_policy: null, p_daily: capChange.dailyCapSubminor,
        p_cycle: capChange.cycleCapSubminor, p_timezone: capChange.businessTimezone });
      capWrites++;
      return saveCapOutcome === 'unconfirmed' ? { error: { message: 'fixture lost response' } } : { data: saveCapOutcome };
    }
    if (name === 'read_owner_regional_prepaid_balance') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: workspaceOwner });
      return read(name, { ...regionalBalanceFixture, providerPaymentId: 'private' });
    }
    if (name === 'read_owner_regional_payment_evidence') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: workspaceOwner });
      return read(name, {
        payments: [{ ...regionalPayment, providerInvoiceId: 'private', receiptDigest: 'private' }],
        hasOlderPayments: false, providerAccount: 'private'
      });
    }
    if (name === 'read_wallet_summary_snapshot') {
      assert.deepEqual(args,{p_brand:'fixture',p_actor:workspaceOwner,p_team_scope:true});
      return read(name,{balance:{availableSubpaise:'125000000',reservedSubpaise:'0'}});
    }
    if (name === 'read_wallet_usage_analytics') {
      assert.deepEqual(args, {
        p_brand: 'fixture', p_actor: workspaceOwner, p_from: '2026-12-06', p_to: '2026-12-07', p_team_scope: true
      });
      return read(name, {
        from: args.p_from, to: args.p_to, totalTokens: '12',
        funding: { includedTokens: '12', prepaidTokens: '0', unclassifiedTokens: '0', creditSpentSubpaise: '0' },
        channels: { widget: '12', whatsapp: '0', instagram: '0', unattributed: '0' }, daily: []
      });
    }
    if (name === 'read_customer_credit_balance') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: workspaceOwner });
      return read(name, { totalAvailableCredits: '1.251', paymentReview: false, rechargeEligible: false });
    }
    if (name === 'read_customer_credit_usage') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: workspaceOwner, p_from: '2026-12-06', p_to: '2026-12-07' });
      return read(name, { consumedCredits: '0.159' });
    }
    if (name === 'read_customer_credit_spending') {
      assert.deepEqual(args, { p_brand: 'fixture', p_actor: workspaceOwner });
      return read(name, { period: null });
    }
    if (name === 'read_customer_credit_billing_history') {
      assert.equal(args.p_brand,'fixture');
      assert.equal(args.p_actor,workspaceOwner);
      const occurredAt='2026-12-06T05:04:03.123456+00:00';
      if(args.p_before_at===null){
        assert.equal(args.p_before_id,null);
        return read(name,{entries:Array.from({length:26},(_,i)=>({id:`manual_refund:fixture-${26-i}`,occurredAt}))});
      }
      assert.equal(args.p_before_at,occurredAt);
      assert.equal(args.p_before_id,'manual_refund:fixture-2');
      return read(name,{entries:[{id:'manual_refund:fixture-1',occurredAt}]});
    }
    if (name === 'read_customer_credit_notifications') {
      assert.deepEqual(args,{p_brand:'fixture',p_actor:workspaceOwner});
      return read(name,{usage:true,payments:true,events:[]});
    }
    if (name === 'update_customer_credit_notifications') {
      assert.deepEqual(args,{p_brand:'fixture',p_actor:workspaceOwner,p_usage:false,p_payments:true});
      return read(name,{usage:false,payments:true,events:[]});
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
    if (name === 'create_workspace_owner_renewal_intent') {
      await read(name);
      if (args.p_brand !== subscription.brand_id || args.p_actor !== workspaceOwner) {
        return { data: null, error: new Error('renewal_not_ready') };
      }
      assert.equal(args.p_id, subscription.id);
      assert.equal(args.p_provider, subscription.provider_subscription_id);
      assert.equal(args.p_status, 'completed');
      assert.equal(args.p_plan, null);
      assert.equal(rows.billing_mandate_replacements, null);
      renewalClaims.push(args.p_actor);
      Object.assign(renewal, {
        id: args.p_replacement, subscription_id: args.p_id, old_provider_subscription_id: args.p_provider,
        provider_subscription_id: null, provider_status: 'creating', consenting_user_id: args.p_actor,
        previous_cancel_requested_at: args.p_cancel_requested_at, previous_cancelled_at: args.p_cancelled_at,
        scheduled_start_at: args.p_paid_until
      });
      rows.billing_mandate_replacements = renewal;
      return { data: null, error: null };
    }
    throw new Error('Unexpected database operation: ' + name);
  }
};

const recoveryUrl = 'https://rzp.io/rzp/fixture123';
billing.dependencies = () => ({
  db,
  gateway: {
    keyId: 'rzp_test_fixture',
    async createRenewal(intent) {
      assert.equal(intent.id, renewal.id);
      renewalCreates.push(intent.consenting_user_id);
      return (await read('create_provider_renewal', {
        id: 'sub_successor', plan_id: intent.provider_plan_id,
        start_at: Date.parse(intent.scheduled_start_at) / 1000, status: 'created'
      })).data;
    },
    async get(id) {
      if (id === renewal.provider_subscription_id) {
        return (await read('replacement_provider_read', {
          id, plan_id: renewal.provider_plan_id, quantity: 1,
          start_at: Date.parse(renewal.scheduled_start_at) / 1000, status: 'created'
        })).data;
      }
      assert.equal(id, subscription.provider_subscription_id);
      recoveryReads++;
      const response = await read('provider_invoice', {
        id, plan_id: subscription.provider_plan_id, quantity: 1,
        start_at: Date.parse(subscription.trial_ends_at) / 1000,
        status: subscription.provider_status === 'completed' ? 'completed' : 'pending', short_url: recoveryUrl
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
  app.use('/analytics', require('../routes/analytics.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const rechargeQuotePath = '/wallet/fixture/quote?netPaise=10000';
  const recoveryPath = '/subscriptions/fixture/renewal/recovery';
  const saveCaps = (actor, daily) => fetch(url + '/subscriptions/fixture/spending-caps', {
    method: 'PUT', headers: { 'x-test-user': actor, 'content-type': 'application/json' },
    body: JSON.stringify({ dailyCapSubpaise: daily, cycleCapSubpaise: 1234567, businessTimezone: 'Asia/Kolkata' }),
    signal: AbortSignal.timeout(5000)
  });
  const subscriptionAction = (actor, action) => fetch(url + '/subscriptions/fixture/' + action, {
    method: 'POST', headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.64' },
    signal: AbortSignal.timeout(5000)
  });
  const startRenewal = (actor, intent = { consentVersion: renewalMandate.CONSENT }) => fetch(url + '/subscriptions/fixture/renewal', {
    method: 'POST', headers: { 'x-test-user': actor, 'content-type': 'application/json' },
    body: JSON.stringify(intent), signal: AbortSignal.timeout(5000)
  });

  const cases = [
    ['/subscriptions/fixture', 'billing_subscriptions', ['subscription', 'amount'], 99900],
    ['/subscriptions/fixture/renewal', 'billing_mandate_replacements', ['renewal', 'providerSubscriptionId'], 'sub_replacement'],
    ['/subscriptions/fixture/plan-change-quote?targetPlanId=standard-test-v1', 'billing_subscription_payments', ['quote', 'currency'], 'INR'],
    ['/subscriptions/fixture/spending-caps', 'ai_spending_policies', ['spendingCaps', 'business_timezone'], 'Asia/Kolkata'],
    ['/wallet/fixture/summary', 'read_wallet_summary_snapshot', ['wallet', 'balance', 'availableSubpaise'], '125000000'],
    ['/wallet/fixture/analytics?from=2026-12-06&to=2026-12-07', 'read_wallet_usage_analytics', ['analytics', 'consumedCredits'], '0.012'],
    [`/wallet/fixture/recharges/${recharge.id}`, 'recharge_provider_order', ['recharge', 'status'], 'order_created'],
    [rechargeQuotePath, 'billing_subscriptions', ['quote', 'totalPaise'], 11800],
    [recoveryPath, 'provider_invoice', ['checkoutUrl'], recoveryUrl]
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

    workspaceOwner = 'successor';
    const readRecovery = () => fetch(url + recoveryPath, { headers: { 'x-test-user': 'successor' } });
    const priorRecoveryReads = recoveryReads;
    const priorPayerLink = await readRecovery();
    assert.equal(priorPayerLink.status, 200);
    assert.deepEqual(await priorPayerLink.json(), { checkoutUrl: null });
    assert.equal(recoveryReads, priorRecoveryReads, 'Do not query a previous payer’s mandate for a successor link.');
    activeRecoveryMandate = { consenting_user_id: 'successor', downgrade_owner_user_id: 'payer' };
    const ownLink = await readRecovery();
    assert.equal(ownLink.status, 200);
    assert.equal(ownLink.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await ownLink.json(), { checkoutUrl: recoveryUrl });

    pendingRead = { name: 'provider_invoice', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const retiredConsent = readRecovery();
    try {
      await Promise.race([pendingRead.entered.promise, retiredConsent.then(response => {
        throw new Error(`Owner recovery finished with HTTP ${response.status} before provider verification.`);
      })]);
      activeRecoveryMandate = { consenting_user_id: 'payer' };
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    assert.deepEqual(await (await retiredConsent).json(), { checkoutUrl: null });
    console.log('PASS renewal recovery is limited to the current owner who authorized the verified mandate.');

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
    const postCreditOrder = actor => fetch(url + '/wallet/fixture/credit-recharges', {
      method: 'POST',
      headers: { 'x-test-user': actor, 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.83' },
      body: JSON.stringify({ credits: 500, expectedPriceVersion: 'credit-recharge-inr-test-v1',
        expectedTotalPaise: 11741, expectedTaxBps: 1800 }),
      signal: AbortSignal.timeout(5000)
    });
    workspaceOwner = 'payer';
    assert.equal((await postCreditOrder('payer')).status, 503);
    walletRecharge.creditRechargeEnabled = brand => brand === 'fixture';
    walletRecharge.createCreditRecharge = async target => {
      assert.deepEqual(target, { brandId: 'fixture', userId: workspaceOwner, credits: 500,
        expectedPriceVersion: 'credit-recharge-inr-test-v1', expectedTotalPaise: 11741, expectedTaxBps: 1800 });
      return (await read('credit_recharge_checkout', { ...recharge, credit_units: 500000,
        credit_price_version: 'credit-recharge-inr-test-v1', net_paise: 9950, tax_paise: 1791, total_paise: 11741 })).data;
    };
    assert.equal((await postCreditOrder('successor')).status, 403);
    pendingRead = { name: 'credit_recharge_checkout', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const formerOwnerCreditOrder = postCreditOrder('payer');
    try {
      await Promise.race([pendingRead.entered.promise, formerOwnerCreditOrder.then(response => {
        throw new Error(`Credit recharge returned HTTP ${response.status} before its controlled provider operation.`);
      })]);
      workspaceOwner = 'successor';
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    const concealedOrder = await formerOwnerCreditOrder;
    assert.equal(concealedOrder.status, 403);
    assert.equal(concealedOrder.headers.get('cache-control'), 'private, no-store');
    assert.doesNotMatch(await concealedOrder.text(), /order_fixture/);
    const currentOwnerCreditOrder = await postCreditOrder('successor');
    assert.equal(currentOwnerCreditOrder.status, 200);
    assert.equal((await currentOwnerCreditOrder.json()).recharge.credits, 500);
    console.log('PASS credit recharge route stays gated and withholds checkout after owner revocation');

    const resumeCreditOrder = (actor, id = recharge.id) => fetch(url + '/wallet/fixture/credit-recharges/' + id + '/checkout', {
      headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.85' }, signal: AbortSignal.timeout(5000)
    });
    assert.equal((await resumeCreditOrder('successor')).status, 503);
    let canResume = true;
    walletRecharge.resumeCreditRecharge = async target => {
      assert.deepEqual(target, { brandId: 'fixture', userId: 'successor', rechargeId: recharge.id });
      if (!canResume) throw new Error('recharge_checkout_unavailable');
      return { ...recharge, credit_units: 500000, credit_price_version: 'credit-recharge-inr-test-v1',
        net_paise: 9950, tax_paise: 1791, total_paise: 11741 };
    };
    process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
    assert.equal((await resumeCreditOrder('successor', '00000000-0000-0000-0000-------------')).status, 400);
    assert.equal((await resumeCreditOrder('payer')).status, 403);
    const resumedRecharge = await resumeCreditOrder('successor');
    assert.equal(resumedRecharge.status, 200);
    assert.equal(resumedRecharge.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await resumedRecharge.json(), { recharge: {
      id: recharge.id, status: 'order_created', credits: 500, priceVersion: 'credit-recharge-inr-test-v1',
      netPaise: 9950, taxPaise: 1791, totalPaise: 11741, currency: 'INR', orderId: 'order_fixture'
    }, keyId: 'rzp_test_fixture' });
    canResume = false;
    const blockedCheckout = await resumeCreditOrder('successor');
    assert.equal(blockedCheckout.status, 409);
    assert.doesNotMatch(await blockedCheckout.text(), /order_fixture|rzp_test_/);
    console.log('PASS private, owner-scoped checkout recovery route and unavailable state');

    const creditPaths = [
      ['/credit-balance', 'read_customer_credit_balance', 'balance', 'totalAvailableCredits', '1.251'],
      ['/credit-usage?from=2026-12-06&to=2026-12-07', 'read_customer_credit_usage', 'usage', 'consumedCredits', '0.159'],
      ['/credit-spending', 'read_customer_credit_spending', 'spending', 'period', null],
      ['/credit-history', 'read_customer_credit_billing_history', null, 'entries', undefined],
      ['/credit-notifications', 'read_customer_credit_notifications', 'notifications', 'usage', true]
    ];
    const creditRead = (path, actor, workspace='fixture') => fetch(url + '/wallet/' + workspace + path, {
      headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.84' }, signal: AbortSignal.timeout(5000)
    });
    for (const [path] of creditPaths) assert.equal((await creditRead(path, 'successor')).status, 503);
    const sharedUsagePath = '/credit-usage?from=2026-12-06&to=2026-12-07';
    const sharedUsageRead = (workspace = 'fixture') => fetch(url + '/analytics/' + workspace + sharedUsagePath, {
      headers: { 'x-test-user': 'manager' }, signal: AbortSignal.timeout(5000)
    });
    assert.equal((await sharedUsageRead()).status, 404);
    const restoreDatabase = process.env.SUPABASE_URL;
    Object.assign(process.env, {
      NODE_ENV: 'staging', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
      SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
      ISOLATED_TEST_SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
      PRODUCTION_SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co'
    });
    try {
      const managerUsage = await sharedUsageRead();
      assert.equal(managerUsage.status, 200);
      assert.equal(managerUsage.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await managerUsage.json(), { usage: { consumedCredits: '0.159' } });
      assert.equal((await sharedUsageRead('foreign')).status, 403);
      assert.equal((await creditRead(sharedUsagePath, 'manager')).status, 403);
      pendingRead = { name: 'read_shared_workspace_credit_usage', entered: Promise.withResolvers(), release: Promise.withResolvers() };
      const duringRevocation = sharedUsageRead();
      try {
        await Promise.race([pendingRead.entered.promise, duringRevocation.then(response => {
          throw new Error(`Shared usage returned HTTP ${response.status} before the controlled snapshot.`);
        })]);
        analyticsAllowed = false;
      } finally {
        pendingRead.release.resolve();
        pendingRead = null;
      }
      assert.equal((await duringRevocation).status, 403);
      assert.equal((await sharedUsageRead()).status, 403);
      analyticsAllowed = true;
      for (const [path, name, field, amount, expected] of creditPaths) {
        workspaceOwner = 'payer';
        assert.equal((await creditRead(path, 'payer', 'foreign')).status, 403);
        pendingRead = { name, entered: Promise.withResolvers(), release: Promise.withResolvers() };
        const beforeTransfer = creditRead(path,'payer');
        try {
          await Promise.race([pendingRead.entered.promise, beforeTransfer.then(response => {
            throw new Error(`Credit read completed with HTTP ${response.status} before the controlled snapshot.`);
          })]);
          workspaceOwner = 'successor';
        } finally {
          pendingRead.release.resolve();
          pendingRead = null;
        }
        const rejected = await beforeTransfer;
        assert.equal(rejected.status,403);
        assert.equal(rejected.headers.get('cache-control'),'private, no-store');
        const authorized = await creditRead(path,'successor');
        assert.equal(authorized.status,200);
        const payload=await authorized.json();
        if(field)assert.equal(payload[field][amount],expected);
        else {
          assert.equal(payload.entries.length,25);
          assert.ok(payload.next);
          const page=await creditRead(path+'?cursor='+encodeURIComponent(payload.next),'successor');
          assert.equal(page.status,200);
          assert.deepEqual(await page.json(),{entries:[{id:'manual_refund:fixture-1',occurredAt:'2026-12-06T05:04:03.123456+00:00'}],next:null});
        }
      }
      assert.equal((await creditRead('/credit-usage?from=2026-12-06&from=2026-12-07&to=2026-12-07','successor')).status,400);
      assert.equal((await creditRead('/credit-history?cursor=malformed','successor')).status,400);
      assert.equal((await creditRead('/credit-history?cursor=malformed&cursor=duplicate','successor')).status,400);
      const saveNotifications=(actor,payload)=>fetch(url+'/wallet/fixture/credit-notifications',{
        method:'PUT',headers:{'x-test-user':actor,'x-forwarded-for':'192.0.2.86','content-type':'application/json'},
        body:JSON.stringify(payload),signal:AbortSignal.timeout(5000)
      });
      assert.equal((await saveNotifications('successor',{usage:'false',payments:true})).status,400);
      const preferences={usage:false,payments:true};
      const savedNotifications=await saveNotifications('successor',preferences);
      assert.equal(savedNotifications.status,200);
      assert.equal(savedNotifications.headers.get('cache-control'),'private, no-store');
      assert.deepEqual((await savedNotifications.json()).notifications,{...preferences,events:[]});
      pendingRead={name:'update_customer_credit_notifications',entered:Promise.withResolvers(),release:Promise.withResolvers()};
      const changedOwner=saveNotifications('successor',preferences);
      try {
        await Promise.race([pendingRead.entered.promise,changedOwner.then(response=>{
          throw new Error('Preference request ended before ownership changed: '+response.status);
        })]);
        workspaceOwner='payer';
      } finally {
        pendingRead.release.resolve();
        pendingRead=null;
      }
      assert.equal((await changedOwner).status,403);
    } finally {
      Object.assign(process.env,{NODE_ENV:'test',SUPABASE_URL:restoreDatabase});
      delete process.env.CREDIT_BILLING_OFFER_TEST_ENABLED;
      delete process.env.ISOLATED_TEST_SUPABASE_URL;
      delete process.env.PRODUCTION_SUPABASE_URL;
    }
    console.log('PASS credit balance, usage, spending and paginated history stay staged and hidden after ownership transfer');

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
    rows.ai_spending_policies = { ...rows.ai_spending_policies, daily_cap_subpaise: '0',
      cycle_cap_subpaise: '9223372036854775807' };
    const exactPolicy = await fetch(url + '/subscriptions/fixture/spending-caps', {
      headers: { 'x-test-user': 'successor', 'x-forwarded-for': '192.0.2.85' },
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(exactPolicy.status, 200);
    assert.deepEqual((await exactPolicy.json()).spendingCaps, { brand_id: 'fixture',
      daily_cap_subpaise: 0, cycle_cap_subpaise: '9223372036854775807',
      business_timezone: 'Asia/Kolkata', updated_at: period.period_start });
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

    subscription.cancel_requested_at = null;
    const replacement = await subscriptionAction('successor', 'renewal/refresh');
    assert.equal(replacement.status, 200);
    assert.equal(replacement.headers.get('cache-control'), 'private, no-store');
    assert.equal((await replacement.json()).renewal.providerSubscriptionId, renewal.provider_subscription_id);
    pendingRead = { name: 'replacement_provider_read', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const revokedReplacement = subscriptionAction('successor', 'renewal/refresh');
    try {
      await Promise.race([pendingRead.entered.promise, revokedReplacement.then(response => {
        throw new Error(`Replacement refresh finished with HTTP ${response.status} before provider verification.`);
      })]);
      workspaceOwner = 'payer';
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    const withheld = await revokedReplacement;
    assert.equal(withheld.status, 403);
    assert.equal(withheld.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await withheld.json(), { error: 'workspace_access_denied' });
    workspaceOwner = 'successor';
    renewal.downgrade_handoff_started_at = period.period_start;
    renewal.consenting_user_id = 'payer';
    const priorHandoff = await subscriptionAction('successor', 'renewal/refresh');
    assert.equal(priorHandoff.status, 403);
    assert.deepEqual(await priorHandoff.json(), { error: 'workspace_access_denied' });
    console.log('PASS renewal refresh follows current authority and withholds an in-flight replacement after revocation.');

    subscription.provider_status = 'completed';
    subscription.trial_ends_at = new Date(Math.floor((now - day) / 1000) * 1000).toISOString();
    subscription.paid_until = new Date(Math.floor((now + 5 * day) / 1000) * 1000).toISOString();
    delete renewal.downgrade_handoff_started_at;
    rows.billing_mandate_replacements = null;
    const stagingFixture = {
      NODE_ENV: 'staging', BILLING_TEST_SCHEDULED_DOWNGRADE_ENABLED: 'true',
      SUPABASE_URL: 'https://staging-db.example.invalid', ISOLATED_TEST_SUPABASE_URL: 'https://staging-db.example.invalid',
      PRODUCTION_SUPABASE_URL: 'https://production-db.example.invalid'
    };
    const previousEnvironment = Object.fromEntries(Object.keys(stagingFixture).map(key => [key, process.env[key]]));
    Object.assign(process.env, stagingFixture);
    try {
      const staleDowngrade = await startRenewal('successor', {
        consentVersion: renewalMandate.DOWNGRADE_CONSENT,
        targetPlanId: 'starter-test-v1',
        expectedPaidUntil: period.period_end
      });
      assert.equal(staleDowngrade.status, 409);
      assert.equal(staleDowngrade.headers.get('cache-control'), 'private, no-store');
      assert.equal((await staleDowngrade.json()).error, 'downgrade_billing_date_changed');
      assert.deepEqual(renewalClaims, []);
      assert.deepEqual(renewalCreates, []);
    } finally {
      for (const [key, value] of Object.entries(previousEnvironment)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const formerOwnerStart = await startRenewal('payer');
    assert.equal(formerOwnerStart.status, 403);
    assert.deepEqual(renewalClaims, []);
    assert.deepEqual(renewalCreates, []);

    for (const checkpoint of ['create_workspace_owner_renewal_intent', 'create_provider_renewal']) {
      workspaceOwner = 'successor';
      const pause = { name: checkpoint, entered: Promise.withResolvers(), release: Promise.withResolvers() };
      pendingRead = pause;
      const start = startRenewal('successor');
      try {
        await Promise.race([pause.entered.promise, start.then(response => {
          throw new Error(`Renewal start finished with HTTP ${response.status} before ${checkpoint}.`);
        })]);
        workspaceOwner = 'payer';
      } finally {
        pendingRead = null;
        pause.release.resolve();
      }
      const denied = await start;
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(await denied.json(), { error: 'workspace_access_denied' });
      const expectedActors = checkpoint === 'create_provider_renewal' ? ['successor'] : [];
      assert.deepEqual(renewalClaims, expectedActors);
      assert.deepEqual(renewalCreates, expectedActors);
    }
    const consentMismatch = await startRenewal('payer');
    assert.equal(consentMismatch.status, 409);
    assert.equal(Object.hasOwn(await consentMismatch.json(), 'renewal'), false);
    workspaceOwner = 'successor';
    const reopened = await startRenewal('successor');
    assert.equal(reopened.status, 200);
    const checkout = await reopened.json();
    assert.equal(checkout.keyId, 'rzp_test_fixture');
    assert.equal(checkout.renewal.providerSubscriptionId, 'sub_successor');
    assert.equal(subscription.owner_user_id, 'payer');
    assert.deepEqual(renewalClaims, ['successor']);
    assert.deepEqual(renewalCreates, ['successor']);
    console.log('PASS successor renewal start, atomic authority, private denial after in-flight revocation and one provider create.');

    Object.assign(process.env, {
      NODE_ENV: 'staging', CREDIT_BILLING_OFFER_TEST_ENABLED: 'true',
      SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
      ISOLATED_TEST_SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
      PRODUCTION_SUPABASE_URL: 'https://apiqffvbwumuwgiutexr.supabase.co',
      REGIONAL_PAID_HISTORY_TEST_BRAND: 'fixture', REGIONAL_PAID_HISTORY_TEST_ENABLED: 'false'
    });
    const regionalHistory = (actor, query = '') => fetch(url + '/subscriptions/fixture/regional-payment-evidence' + query, {
      headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.118' }, signal: AbortSignal.timeout(5000)
    });
    assert.equal((await regionalHistory('successor')).status, 404);
    process.env.REGIONAL_PAID_HISTORY_TEST_ENABLED = 'true';
    assert.equal((await regionalHistory('payer')).status, 403);
    assert.equal((await regionalHistory('successor', '?currency=INR')).status, 400);
    const evidence = await regionalHistory('successor');
    assert.equal(evidence.status, 200);
    assert.equal(evidence.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await evidence.json(), { payments: [regionalPayment], hasOlderPayments: false });
    pendingRead = { name: 'read_owner_regional_payment_evidence', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const regionalInFlight = regionalHistory('successor');
    try {
      await Promise.race([pendingRead.entered.promise, regionalInFlight.then(response => {
        throw new Error(`Regional history returned HTTP ${response.status} before the controlled snapshot.`);
      })]);
      workspaceOwner = 'payer';
      pendingRead.release.resolve();
      const revoked = await regionalInFlight;
      assert.equal(revoked.status, 403);
      assert.deepEqual(await revoked.json(), { error: 'workspace_access_denied' });
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    console.log('PASS regional payment evidence is owner-scoped, original-currency, private and redacted on in-flight revocation.');

    Object.assign(process.env, {
      REGIONAL_CREDIT_CONTRACT_TEST_BRAND: 'fixture', REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
      REGIONAL_PAID_CAP_SETTINGS_TEST_ENABLED: 'false'
    });
    const regionalCaps = (actor, body) => fetch(url + '/subscriptions/fixture/regional-spending-caps', {
      headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.119', 'content-type': 'application/json' },
      ...(body ? { method: 'PUT', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5000)
    });
    assert.equal((await regionalCaps('payer')).status, 404);
    process.env.REGIONAL_PAID_CAP_SETTINGS_TEST_ENABLED = 'true';
    assert.equal((await regionalCaps('successor', capChange)).status, 403);
    assert.equal((await regionalCaps('payer', { ...capChange, dailyCapSubminor: 9007199254740992 })).status, 400);
    assert.equal((await regionalCaps('payer', { ...capChange, dailyCapSubminor: '9223372036854775808' })).status, 400);
    assert.equal(capWrites, 0);
    const capRead = await regionalCaps('payer');
    assert.equal(capRead.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await capRead.json(), { policy: { currency: 'USD', dailyCapSubminor: capChange.dailyCapSubminor, cycleCapSubminor: '0' } });
    saveCapOutcome = 'unconfirmed';
    const lostSave = await regionalCaps('payer', capChange);
    assert.equal(lostSave.status, 503);
    assert.deepEqual(await lostSave.json(), { error: 'regional_cap_save_unconfirmed', retryWithSameRequestId: true });
    saveCapOutcome = 'already_recorded';
    assert.deepEqual(await (await regionalCaps('payer', capChange)).json(), { status: 'already_recorded' });
    saveCapOutcome = 'policy_changed';
    assert.equal((await regionalCaps('payer', capChange)).status, 409);
    console.log('PASS owner regional cap controls preserve exact amounts and safe retry.');
    process.env.REGIONAL_PREPAID_BALANCE_TEST_ENABLED = 'false';
    const regionalBalance = (actor, query = '') => fetch(url + '/subscriptions/fixture/regional-prepaid-balance' + query, {
      headers: { 'x-test-user': actor, 'x-forwarded-for': '192.0.2.120' }, signal: AbortSignal.timeout(5000)
    });
    assert.equal((await regionalBalance('payer')).status, 404);
    process.env.REGIONAL_PREPAID_BALANCE_TEST_ENABLED = 'true';
    assert.equal((await regionalBalance('successor')).status, 403);
    assert.equal((await regionalBalance('payer', '?currency=INR')).status, 400);
    const balanceResponse = await regionalBalance('payer');
    assert.equal(balanceResponse.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await balanceResponse.json(), { balance: {
      contractRequestId: regionalPrepaidBalance.contractRequestId, currency: 'USD',
      commercialVersion: 'credit-subscription-usd-v1', usagePriceVersion: 'credit-recharge-usd-v1',
      postedCredits: '9007199254740.996', availableCredits: '9007199254740.992', heldCredits: '0.001',
      consumedCredits: '0.001', adjustmentBlockedCredits: '0.001', reviewBlockedCredits: '0.001'
    } });
    regionalBalanceFixture = { ...regionalPrepaidBalance, postedTokens: '9007199254740995' };
    assert.equal((await regionalBalance('payer')).status, 503);
    regionalBalanceFixture = regionalPrepaidBalance;

    pendingRead = { name: 'read_owner_regional_prepaid_balance', entered: Promise.withResolvers(), release: Promise.withResolvers() };
    const balanceInFlight = regionalBalance('payer');
    try {
      await Promise.race([pendingRead.entered.promise, balanceInFlight.then(response => {
        throw new Error(`Regional balance returned HTTP ${response.status} before the controlled snapshot.`);
      })]);
      workspaceOwner = 'successor';
      pendingRead.release.resolve();
      const revoked = await balanceInFlight;
      assert.equal(revoked.status, 403);
      assert.deepEqual(await revoked.json(), { error: 'workspace_access_denied' });
    } finally {
      pendingRead.release.resolve();
      pendingRead = null;
    }
    console.log('PASS regional prepaid balance uses exact original-currency buckets and withholds a revoked response.');

  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
