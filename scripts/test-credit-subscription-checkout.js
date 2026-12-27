const { reserveOwnerRegionalCreditContract } = require('../services/regionalCreditContract.service');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { isDeepStrictEqual } = require('node:util');
const billing = require('../services/subscriptionBilling.service');
const { creditSubscriptionPlan, creditTestProviderPlanName, creditOfferPreview, getRegionalCreditOffer, getRegionalCreditRechargeVersion,
  quoteCreditRecharge, quoteRegionalCreditRecharge, unitsPerCredit,
  verifyRegionalCreditProviderPlan, buildRegionalCreditSubscriptionSnapshot } = require('../services/creditBillingCatalog.service');

const brandId = 'credit-qa';
const userId = 'credit-owner';
const providerPlan = 'plan_CreditQA';
const request = { brandId, userId, planId: creditSubscriptionPlan.id,
  consentVersion: billing.CONSENT, expectedTrialCredits: 27 };
const stagingDb = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const flags = {
  NODE_ENV: 'staging', SUPABASE_URL: stagingDb, ISOLATED_TEST_SUPABASE_URL: stagingDb,
  PRODUCTION_SUPABASE_URL: 'https://prod-fixture.supabase.co',
  BILLING_TEST_ENABLED: 'true', WORKSPACE_TEAM_STAGING_ENABLED: 'true',
  AI_TRIAL_METERING_ENABLED: 'true', AI_WALLET_FOUNDATION_ENABLED: 'true', AI_FUNDED_USAGE_ENABLED: 'true',
  CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', CREDIT_SUBSCRIPTION_TEST_ENABLED: 'true',
  CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED: 'false',
  CREDIT_SUBSCRIPTION_TEST_BRAND: brandId, CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS: '27',
  RAZORPAY_KEY_ID: 'rzp_test_Fixture', RAZORPAY_KEY_SECRET: 'fixture',
  RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ [creditSubscriptionPlan.id]: providerPlan, 'starter-test-v1': 'plan_Legacy' })
};

function fixture(t, extraFlags = {}) {
  const env = { ...flags, ...extraFlags };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const f = { role: 'owner', eligibility: 'available', state: null, changes: [], alterPlan: {}, alterMandate: {} };
  const ok = data => ({ data, error: null });
  f.db = {
    from(table) {
      assert.equal(table, 'billing_subscriptions');
      const fields = [];
      let patch;
      return {
        select() { return this; },
        eq(key, value) { fields.push([key, value]); return this; },
        is(key, value) { return this.eq(key, value); },
        update(value) { patch = value; return this; },
        maybeSingle() {
          if (!f.state || fields.some(([key, value]) => f.state[key] !== value)) return ok(null);
          if (patch) { f.changes.push('attach'); Object.assign(f.state, patch); }
          return ok({ ...f.state });
        }
      };
    },
    rpc(name, args) {
      if (name === 'workspace_team_role') return ok(f.role);
      if (name === 'customer_credit_trial_status') return ok(f.eligibility);
      assert.equal(name, 'reserve_customer_credit_subscription');
      if (f.state) throw new Error('subscription_exists');
      assert.equal(args.p_actor, userId);
      assert.equal(args.p_brand, brandId);
      assert.equal(args.p_trial_units, 27000);
      assert.equal(args.p_provider_plan, providerPlan);
      assert.equal(args.p_paid_daily_safety_units,
        process.env.CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED === 'true' ? 36000 : undefined);
      f.changes.push('reserve');
      f.state = { id: args.p_subscription, brand_id: brandId, owner_user_id: userId, plan_version: request.planId,
        provider_plan_id: providerPlan, credit_trial_units: args.p_trial_units, provider_subscription_id: null,
        credit_paid_daily_safety_units: args.p_paid_daily_safety_units ?? null,
        attempt_no: 1, ...billing.newTrialWindow(Date.now()) };
      return ok({ ...f.state });
    }
  };
  f.gateway = {
    keyId: flags.RAZORPAY_KEY_ID,
    async plan(id) {
      f.changes.push('verify_plan');
      return { id, entity: 'plan', period: 'monthly', interval: 1, item: {
        name: creditTestProviderPlanName, amount: 99900, currency: 'INR'
      }, ...f.alterPlan };
    },
    async create(intent) {
      assert.equal(intent.id, f.state.id);
      f.changes.push('create');
      if (f.failCreate) throw new Error('provider_timeout');
      const firstCharge = Date.parse(intent.trial_ends_at) / 1000;
      return { id: 'sub_CreditFixture', plan_id: providerPlan, status: 'created', quantity: 1,
        start_at: firstCharge, expire_by: firstCharge - 72 * 3600,
        notes: { teviq_subscription_id: intent.id, teviq_attempt_no: '1' }, ...f.alterMandate };
    }
  };
  return f;
}

test('regional offers fix both prices and share one immutable credit product', () => {
  assert.equal(unitsPerCredit, 1_000);
  const expected = [
    ['india', 'INR', 'credit-subscription-inr-v2', 99_900, 'credit-recharge-inr-v3', 19_900],
    ['international', 'USD', 'credit-subscription-usd-v1', 1_999, 'credit-recharge-usd-v1', 399]
  ];
  for (const [market, currency, version, amountMinor, rateVersion, rateMinor] of expected) {
    const offer = getRegionalCreditOffer(market);
    assert.deepEqual(offer, {
      market,
      includedConversationEstimate: 150,
      subscription: {
        productId: 'teviq', version, name: 'Teviq', amountMinor, currency, interval: 'month',
        monthlyCredits: 1_000, channels: ['widget', 'whatsapp', 'instagram'], trialDays: 3
      },
      recharge: { version: rateVersion, currency, priceQuantity: 1_000, amountMinor: rateMinor }
    });
    assert.ok([offer, offer.subscription, offer.subscription.channels, offer.recharge].every(Object.isFrozen));
  }
  for (const market of ['INR', 'unsupported', '', 'constructor', '__proto__', null]) {
    assert.equal(getRegionalCreditOffer(market), null);
    assert.throws(() => quoteRegionalCreditRecharge(market, 1_000, 0), /credit_market_unavailable/);
  }
});

test('regional recharge quotes use the exact tariff and round in original minor units', () => {
  assert.deepEqual(quoteRegionalCreditRecharge('india', 1_000, 0), {
    priceVersion: 'credit-recharge-inr-v3', currency: 'INR', credits: 1_000,
    netMinor: 19_900, taxMinor: 0, totalMinor: 19_900, taxBps: 0
  });
  assert.equal(quoteRegionalCreditRecharge('india', 1_000, 1_800).totalMinor, 23_482);
  assert.equal(getRegionalCreditRechargeVersion('india', 'credit-recharge-inr-v2').amountMinor, 20_000);
  assert.equal(getRegionalCreditRechargeVersion('international', 'credit-recharge-inr-v3'), null);
  assert.deepEqual(quoteRegionalCreditRecharge('international', 1_000, 0), {
    priceVersion: 'credit-recharge-usd-v1', currency: 'USD', credits: 1_000,
    netMinor: 399, taxMinor: 0, totalMinor: 399, taxBps: 0
  });
  assert.equal(quoteRegionalCreditRecharge('international', 500, 0).netMinor, 200);
  for (const credits of [1, 0, -1, 1_000.5, '1000', Infinity]) {
    assert.throws(() => quoteRegionalCreditRecharge('international', credits, 0), /invalid_credit_quantity/);
  }
  assert.throws(() => quoteRegionalCreditRecharge('india', Number.MAX_SAFE_INTEGER, 0), /invalid_credit_quantity/);
  assert.throws(() => quoteRegionalCreditRecharge('india', 1_000, null), /recharge_tax_unavailable/);
});

test('existing preview, recharge price and checkout gate remain bound to their original versions', async t => {
  const preview = creditOfferPreview({ ...flags, WALLET_RECHARGE_TAX_BPS: '0' });
  assert.equal(preview.subscription.version, 'credit-subscription-inr-v1');
  assert.equal(preview.recharge.priceVersion, 'credit-recharge-inr-test-v1');
  assert.equal(quoteCreditRecharge(1_000, 0).totalMinor, 19_900);
  const f = fixture(t);
  for (const market of ['india', 'international']) {
    const { version } = getRegionalCreditOffer(market).subscription;
    await assert.rejects(billing.start({ ...request, planId: version }, f), /invalid_plan/);
  }
  assert.deepEqual(f.changes, []);
});

test('regional provider read-back binds the exact monthly Test Mode plan for each market', async () => {
  const fixtures = [
    ['india', 'credit-subscription-inr-v2', 'plan_India', 'Teviq AI Credits INR v2 (Test)', 99_900, 'INR'],
    ['international', 'credit-subscription-usd-v1', 'plan_Usd', 'Teviq AI Credits USD v1 (Test)', 1_999, 'USD']
  ];
  for (const [market, version, providerPlanId, name, amountMinor, currency] of fixtures) {
    const mapping = { [version]: providerPlanId, [creditSubscriptionPlan.id]: 'plan_Original' };
    let calls = 0;
    const verify = plan => verifyRegionalCreditProviderPlan({ plan: async id => {
      assert.equal(id, providerPlanId);
      calls++;
      return plan;
    } }, mapping, market);
    const item = { name, amount: amountMinor, currency };
    const exact = { id: providerPlanId, entity: 'plan', period: 'monthly', interval: 1, item };
    assert.deepEqual(await verify(exact), { version, providerPlanId, amountMinor, currency, period: 'monthly', interval: 1 });
    for (const plan of [{ ...exact, id: 'plan_Original' }, { ...exact, interval: 12 }, { ...exact, period: 'yearly' },
      { ...exact, entity: 'subscription' }, { ...exact, item: { ...item, amount: String(amountMinor) } },
      { ...exact, item: { ...item, currency: currency === 'INR' ? 'USD' : 'INR' } },
      { ...exact, item: { ...item, name: creditTestProviderPlanName } }, null]) {
      await assert.rejects(verify(plan), /credit_plan_terms_mismatch/);
    }
    assert.equal(calls, 9);
  }
});

test('read-back denies unavailable, malformed and aliased regional mappings without provider requests', async () => {
  const shouldNotRead = { plan: async () => assert.fail('The provider was contacted for an ineligible plan') };
  const version = 'credit-subscription-usd-v1';
  await assert.rejects(verifyRegionalCreditProviderPlan(shouldNotRead, {}, 'unsupported'), /credit_market_unavailable/);
  for (const mapping of [{}, null, { [version]: ['plan_A'] }, { [version]: 'plan_A', [creditSubscriptionPlan.id]: 'plan_A' }]) {
    await assert.rejects(verifyRegionalCreditProviderPlan(shouldNotRead, mapping, 'international'), /credit_plan_not_configured/);
  }
});

test('the regional contract snapshot binds reviewed policy and exact verified Test Mode terms', async () => {
  const fixtures = [
    ['india', 'INR', 'india-billing-country-v1', 'credit-subscription-inr-v2', 'plan_India', 'v2', 99_900],
    ['india', 'INR', 'india-billing-country-v2', 'credit-subscription-inr-v2', 'plan_India', 'v2', 99_900],
    ['international', 'USD', 'qa-international-policy-v1', 'credit-subscription-usd-v1', 'plan_Dollars', 'v1', 1_999]
  ];
  for (const [market, currency, policyVersion, commercialVersion, providerPlanId, providerVersion, amountMinor] of fixtures) {
    const reads = [];
    const item = { name: `Teviq AI Credits ${currency} ${providerVersion} (Test)`, amount: amountMinor, currency };
    const gateway = { keyId: flags.RAZORPAY_KEY_ID, async plan(id) {
      reads.push(id);
      return { id, entity: 'plan', period: 'monthly', interval: 1, privateProviderField: 'fixture', item };
    } };
    const snapshot = await buildRegionalCreditSubscriptionSnapshot({
      marketProjection: { market, currency, policyVersion }, env: flags, gateway, mappings: { [commercialVersion]: providerPlanId }
    });
    assert.deepEqual(snapshot, {
      market, policyVersion, commercialVersion, amountMinor, currency, monthlyCredits: 1_000,
      channels: ['widget', 'whatsapp', 'instagram'], interval: 'month', intervalCount: 1, providerPlanId
    });
    assert.ok(Object.isFrozen(snapshot) && Object.isFrozen(snapshot.channels));
    assert.deepEqual(reads, [providerPlanId]);
  }
});

test('snapshot fails closed on unreviewed projection or unsafe environment before provider work', async () => {
  const version = 'credit-subscription-inr-v2';
  const reviewed = { market: 'india', currency: 'INR', policyVersion: 'india-billing-country-v1' };
  const gateway = { keyId: flags.RAZORPAY_KEY_ID, plan: async () => assert.fail('The provider was contacted for an invalid snapshot') };
  const inputs = { marketProjection: reviewed, env: flags, gateway, mappings: { [version]: 'plan_India' } };
  for (const marketProjection of [null, [reviewed], Object.create(reviewed), { ...reviewed, actor: 'fixture' },
    { ...reviewed, market: 'international' }, { ...reviewed, currency: 'USD' },
    { ...reviewed, policyVersion: 'wrong policy' },
    { ...reviewed, policyVersion: null }, { market: 'india', currency: 'INR' }]) {
    await assert.rejects(buildRegionalCreditSubscriptionSnapshot({ ...inputs, marketProjection }), /reviewed_billing_market_unavailable/);
  }
  for (const env of [{ ...flags, NODE_ENV: 'production' }, { ...flags, BILLING_TEST_ENABLED: 'false' },
    { ...flags, NODE_ENV: 'test' }, { ...flags, SUPABASE_URL: flags.PRODUCTION_SUPABASE_URL },
    { ...flags, SUPABASE_URL: 'https://other.supabase.co', ISOLATED_TEST_SUPABASE_URL: 'https://other.supabase.co' },
    { ...flags, RAZORPAY_KEY_ID: 'rzp_live_Fixture' }, { ...flags, RAZORPAY_KEY_ID: 'rzp_test_Different' }]) {
    await assert.rejects(buildRegionalCreditSubscriptionSnapshot({ ...inputs, env }), /isolated_staging_test_mode_required/);
  }
  const aliases = { [version]: 'plan_India', [creditSubscriptionPlan.id]: 'plan_India' };
  for (const mappings of [{}, Object.create(inputs.mappings), aliases]) {
    await assert.rejects(buildRegionalCreditSubscriptionSnapshot({ ...inputs, mappings }), /credit_plan_not_configured/);
  }
});

test('an incorrectly priced Test Mode plan cannot produce a contract snapshot', async () => {
  let reads = 0;
  await assert.rejects(buildRegionalCreditSubscriptionSnapshot({
    marketProjection: { market: 'international', currency: 'USD', policyVersion: 'qa-policy-v1' },
    env: flags, mappings: { 'credit-subscription-usd-v1': 'plan_Dollars' }, gateway: {
      keyId: flags.RAZORPAY_KEY_ID,
      async plan(id) {
        reads++;
        return { id, entity: 'plan', period: 'monthly', interval: 1,
          item: { name: 'Teviq AI Credits USD v1 (Test)', amount: 999, currency: 'USD' } };
      }
    }
  }), /credit_plan_terms_mismatch/);
  assert.equal(reads, 1);
});

test('owner regional reservation submits only server-reviewed terms in both currencies', async () => {
  for (const [market, currency, version, amount, preparation] of [
    ['india', 'INR', 'v2', 99_900], ['international', 'USD', 'v1', 1_999],
    ['india', 'INR', 'v2', 99_900, true]
  ]) {
    const brandId = preparation ? 'teviq-billing-qa-5b5960340dba' : 'regional-qa';
    const userId = 'user_RegionalOwner';
    const requestId = 'a49c516f-f5ad-4126-8649-63f883716a01';
    const commercialVersion = `credit-subscription-${currency.toLowerCase()}-${version}`;
    const env = {
      ...flags,
      BILLING_TEST_ENABLED: preparation ? 'false' : 'true',
      REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
      REGIONAL_CREDIT_CONTRACT_TEST_BRAND: brandId,
      RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ [commercialVersion]: 'plan_Test' })
    };
    const calls = [];
    let outcome = 'reserved';
    let marketProjection = { market, currency, policyVersion: preparation ? 'india-billing-country-v1' : 'fixture-v1' };
    const deps = {
      env,
      gateway: {
        keyId: flags.RAZORPAY_KEY_ID,
        async plan(id) {
          calls.push(['provider', id]);
          return { id, entity: 'plan', period: 'monthly', interval: 1,
            item: { name: `Teviq AI Credits ${currency} ${version} (Test)`, currency, amount } };
        }
      },
      db: {
        async rpc(name, args) {
          calls.push([name, args]);
          return { data: name === 'resolve_reviewed_workspace_billing_market' ? marketProjection : outcome };
        }
      }
    };
    const request = { brandId, userId, requestId, currency: 'GBP', amountMinor: 1, providerPlanId: 'plan_Client' };
    assert.equal(await reserveOwnerRegionalCreditContract(request, deps), 'reserved');
    assert.deepEqual(calls, [
      ['resolve_reviewed_workspace_billing_market', { p_brand: brandId, p_actor: userId }],
      ['provider', 'plan_Test'],
      ['reserve_reviewed_regional_credit_contract', {
        p_brand: brandId, p_actor: userId, p_request_id: requestId,
        p_snapshot: {
          ...marketProjection, commercialVersion, amountMinor: amount, monthlyCredits: 1_000,
          channels: ['widget', 'whatsapp', 'instagram'], interval: 'month', intervalCount: 1, providerPlanId: 'plan_Test'
        }
      }]
    ]);
    for (outcome of ['already_reserved', 'reviewed_market_unavailable', 'test_plan_unattested',
      'billing_history_requires_review', 'request_conflict', 'workspace_contract_conflict']) {
      assert.equal(await reserveOwnerRegionalCreditContract(request, deps), outcome);
    }
    outcome = 'unexpected';
    await assert.rejects(reserveOwnerRegionalCreditContract(request, deps), /regional_credit_contract_unavailable/);
    calls.length = 0;
    await assert.rejects(reserveOwnerRegionalCreditContract({ ...request, brandId: 'different' }, deps),
      /regional_credit_contract_unavailable/);
    await assert.rejects(reserveOwnerRegionalCreditContract(request, { ...deps, env: { ...env, NODE_ENV: 'production' } }),
      /regional_credit_contract_unavailable/);
    await assert.rejects(reserveOwnerRegionalCreditContract({ ...request, requestId: 'bad' }, deps),
      /invalid_regional_contract_request/);
    assert.deepEqual(calls, []);
    if (preparation) {
      marketProjection = { market: 'international', currency: 'USD', policyVersion: 'fixture-v1' };
      await assert.rejects(reserveOwnerRegionalCreditContract(request, deps), /reviewed_billing_market_unavailable/);
      assert.deepEqual(calls.map(([name]) => name), ['resolve_reviewed_workspace_billing_market']);
      calls.length = 0;
    }
    marketProjection = null;
    assert.equal(await reserveOwnerRegionalCreditContract(request, deps), 'reviewed_market_unavailable');
    assert.deepEqual(calls, [
      ['resolve_reviewed_workspace_billing_market', { p_brand: brandId, p_actor: userId }]
    ]);
  }
});

test('staged owner routes bind reservation replay and reviewed recharge quotes', async t => {
  const owner = 'user_RegionalOwner';
  const requestId = 'a49c516f-f5ad-4126-8649-63f883716a01';
  const version = 'credit-subscription-inr-v2';
  const env = {
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_BRAND: brandId,
    REGIONAL_PREPAID_QUOTE_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_QUOTE_TEST_BRAND: brandId,
    SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ [version]: 'plan_RegionalIndia' })
  };
  fixture(t, env);
  const reservationAttempts = [];
  let currentOwner = owner;
  let planReads = 0;
  const issuedQuote = { quoteId: requestId, packageVersion: 'fixture-inr-v1', currency: 'INR',
    creditTokens: 500000, netMinor: 10000, taxMinor: 1800, totalMinor: 11800 };
  const quoteAttempts = [];
  let acceptance;
  const db = {
    async rpc(name, args) {
      if (name === 'workspace_team_role') {
        return { data: args.p_user_id === currentOwner ? 'owner' : 'admin' };
      }
      if (name === 'resolve_reviewed_workspace_billing_market') {
        assert.deepEqual(args, { p_brand: brandId, p_actor: owner });
        return { data: { market: 'india', currency: 'INR', policyVersion: 'fixture-v1' } };
      }
      if (name === 'issue_reviewed_regional_prepaid_quote') {
        quoteAttempts.push(args);
        return { data: args.p_package === issuedQuote.packageVersion
          ? { status: 'quoted', quote: issuedQuote } : { status: 'package_unavailable' } };
      }
      if (name === 'accept_reviewed_regional_prepaid_quote') {
        assert.deepEqual({ ...args, p_terms: undefined }, {
          p_brand: brandId, p_actor: owner, p_id: requestId, p_consent: 'regional-prepaid-v1', p_terms: undefined
        });
        if (args.p_terms.totalMinor !== issuedQuote.totalMinor) return { data: 'consent_mismatch' };
        if (acceptance) return { data: 'already_accepted' };
        acceptance = args.p_terms;
        return { data: 'accepted' };
      }
      assert.equal(name, 'reserve_reviewed_regional_credit_contract');
      assert.equal(args.p_actor, owner);
      assert.equal(args.p_snapshot.providerPlanId, 'plan_RegionalIndia');
      reservationAttempts.push(args.p_request_id);
      if (reservationAttempts.length === 3) currentOwner = 'user_NewOwner';
      return reservationAttempts.length === 1 ? { error: new Error('lost response') } : { data: 'already_reserved' };
    }
  };
  t.mock.method(require('@supabase/supabase-js'), 'createClient', () => db);
  t.mock.method(billing, 'dependencies', () => ({
    db,
    gateway: {
      keyId: flags.RAZORPAY_KEY_ID,
      async plan(id) {
        planReads++;
        return { id, entity: 'plan', period: 'monthly', interval: 1,
          item: { name: 'Teviq AI Credits INR v2 (Test)', currency: 'INR', amount: 99_900 } };
      }
    }
  }));
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { sessionType: 'clerk', userId: req.get('x-test-user') };
    next();
  });
  app.use(require('../routes/subscriptions.routes'));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const reserve = (actor = owner, body = { requestId }, workspace = brandId) =>
    fetch(`${base}/${workspace}/regional-checkout/reservation`, {
      method: 'POST',
      headers: { 'x-test-user': actor, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000)
    });

  process.env.REGIONAL_CREDIT_CONTRACT_TEST_ENABLED = 'false';
  assert.equal((await reserve()).status, 404);
  process.env.REGIONAL_CREDIT_CONTRACT_TEST_ENABLED = 'true';
  assert.equal((await reserve(owner, { requestId }, 'other-workspace')).status, 404);
  assert.equal((await reserve('user_FormerOwner')).status, 403);
  assert.equal((await reserve(owner, { requestId, amountMinor: 1 })).status, 400);
  assert.equal((await reserve(owner, { requestId: 'bad' })).status, 400);
  assert.deepEqual(reservationAttempts, []);

  const ambiguous = await reserve();
  assert.equal(ambiguous.status, 503);
  assert.equal(ambiguous.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await ambiguous.json(), {
    error: 'regional_contract_reservation_unconfirmed', retryWithSameRequestId: true
  });
  const replay = await reserve();
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { status: 'already_reserved', checkoutAvailable: false });
  const quote = (actor, payload) => fetch(`${base}/${brandId}/regional-recharge/quote`, {
    method: 'POST',
    headers: { 'x-test-user': actor, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000)
  });
  const quoteRequest = { requestId, packageVersion: issuedQuote.packageVersion };
  process.env.REGIONAL_PREPAID_QUOTE_TEST_ENABLED = 'false';
  assert.equal((await quote(owner, quoteRequest)).status, 404);
  process.env.REGIONAL_PREPAID_QUOTE_TEST_ENABLED = 'true';
  assert.equal((await quote('user_FormerOwner', quoteRequest)).status, 403);
  assert.equal((await quote(owner, { ...quoteRequest, totalMinor: 1 })).status, 400);
  assert.deepEqual(quoteAttempts, []);
  const quoted = await quote(owner, quoteRequest);
  assert.equal(quoted.status, 200);
  assert.equal(quoted.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await quoted.json(), { quote: issuedQuote, checkoutAvailable: false });
  assert.deepEqual(quoteAttempts, [{ p_brand: brandId, p_actor: owner, p_id: requestId, p_package: issuedQuote.packageVersion }]);
  assert.equal((await quote(owner, { ...quoteRequest, packageVersion: 'unknown' })).status, 409);
  const accept = (actor, received, consentVersion = 'regional-prepaid-v1') =>
    fetch(`${base}/${brandId}/regional-recharge/quote/accept`, {
      method: 'POST', headers: { 'x-test-user': actor, 'content-type': 'application/json' },
      body: JSON.stringify({ quote: received, consentVersion }), signal: AbortSignal.timeout(5000)
    });
  assert.equal((await accept('user_FormerOwner', issuedQuote)).status, 403);
  assert.equal((await accept(owner, issuedQuote, 'wrong-version')).status, 400);
  assert.equal((await accept(owner, { ...issuedQuote, totalMinor: 1 })).status, 409);
  assert.equal(acceptance, undefined);
  assert.deepEqual(await (await accept(owner, issuedQuote)).json(), { status: 'accepted', checkoutAvailable: false });
  assert.deepEqual(await (await accept(owner, issuedQuote)).json(), { status: 'already_accepted', checkoutAvailable: false });
  assert.equal(planReads, 2, 'Issuing a reviewed quote must not call the payment provider');

  const revoked = await reserve();
  assert.equal(revoked.status, 403);
  assert.deepEqual(await revoked.json(), { error: 'workspace_access_denied' });
  assert.equal((await reserve()).status, 403);
  assert.deepEqual(reservationAttempts, [requestId, requestId, requestId]);
});

test('eligibility and explicit credit consent precede provider work', async t => {
  const f = fixture(t);
  await assert.rejects(billing.start({ ...request, brandId: 'other-qa' }, f), /credit_subscription_unavailable/);
  await assert.rejects(billing.start({ ...request, expectedTrialCredits: 28 }, f), /credit_trial_terms_changed/);
  await assert.rejects(billing.start({ ...request, planId: 'starter-test-v1' }, f), /credit_subscription_unavailable/);
  f.eligibility = 'verification_required';
  await assert.rejects(billing.start(request, f), /verified_business_trial_required/);
  f.role = 'admin';
  await assert.rejects(billing.start(request, f), /workspace_access_denied/);
  assert.deepEqual(f.changes, []);
});

test('the gate rejects aliased products and unconfigured trial allowances', async t => {
  const f = fixture(t, { RAZORPAY_TEST_PLAN_IDS: JSON.stringify({
    [creditSubscriptionPlan.id]: providerPlan, 'starter-test-v1': providerPlan
  }) });
  await assert.rejects(billing.start(request, f), /credit_subscription_unavailable/);
  process.env.RAZORPAY_TEST_PLAN_IDS = flags.RAZORPAY_TEST_PLAN_IDS;
  process.env.CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS = '';
  await assert.rejects(billing.start(request, f), /credit_subscription_unavailable/);
  assert.deepEqual(f.changes, []);
});

test('wrong provider terms are rejected and an ambiguous create is never dispatched twice', async t => {
  const f = fixture(t);
  f.alterPlan = { item: { name: 'Legacy Starter', amount: 99900, currency: 'INR' } };
  await assert.rejects(billing.start(request, f), /plan_mismatch/);
  f.alterPlan = {};
  f.failCreate = true;
  await assert.rejects(billing.start(request, f), /provider_timeout/);
  const pending = await billing.start(request, f);
  assert.equal(pending.provider_subscription_id, null);
  assert.deepEqual(f.changes, ['verify_plan', 'verify_plan', 'reserve', 'create']);
});

test('a successful checkout binds once to its own mandate and original trial offer', async t => {
  const f = fixture(t);
  const state = await billing.start(request, f);
  process.env.CREDIT_SUBSCRIPTION_TEST_TRIAL_CREDITS = '31';
  await assert.rejects(billing.start({ ...request, expectedTrialCredits: 31 }, f), /credit_trial_terms_changed/);
  const replay = await billing.start(request, f);
  assert.equal(replay.provider_subscription_id, state.provider_subscription_id);
  assert.equal(billing.publicState(replay).trialCredits, 27);
  assert.deepEqual(f.changes, ['verify_plan', 'reserve', 'create', 'attach']);
});

test('checkout cannot return a mandate with an altered consent deadline or owner scope', async t => {
  const f = fixture(t);
  f.alterMandate = { expire_by: 123 };
  await assert.rejects(billing.start(request, f), /subscription_creation_requires_review/);
  assert.equal(f.state.provider_subscription_id, null);
  assert.deepEqual(f.changes, ['verify_plan', 'reserve', 'create']);
  f.role = 'viewer';
  await assert.rejects(billing.start(request, f), /workspace_access_denied/);
});

test('the paid safety pilot stays scoped to the exact isolated checkout and survives retries', async t => {
  const f = fixture(t, { CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED: 'true' });
  process.env.NODE_ENV = 'production';
  await assert.rejects(billing.start(request, f), /credit_subscription_unavailable/);
  process.env.NODE_ENV = 'staging';
  process.env.ISOLATED_TEST_SUPABASE_URL = 'https://other-stage.supabase.co';
  await assert.rejects(billing.start(request, f), /credit_subscription_unavailable/);
  process.env.ISOLATED_TEST_SUPABASE_URL = stagingDb;
  await assert.rejects(billing.start({ ...request, brandId: 'other-qa' }, f), /credit_subscription_unavailable/);
  assert.deepEqual(f.changes, []);
  const state = await billing.start(request, f);
  assert.equal(state.credit_paid_daily_safety_units, 36000);
  process.env.CREDIT_PAID_DAILY_SAFETY_TEST_ENABLED = 'false';
  const replay = await billing.start(request, f);
  assert.equal(replay.credit_paid_daily_safety_units, 36000);
  assert.deepEqual(f.changes, ['verify_plan', 'reserve', 'create', 'attach']);
});

test('regional prepaid order binding reads only an exact unpaid Test Mode order', async () => {
  const { bindRegionalPrepaidOrder } = require('../services/regionalPrepaidOrderBinding.service');
  for (const [currency, priceVersion, totalMinor] of [
    ['INR', 'credit-recharge-inr-v2', 11800], ['USD', 'credit-recharge-usd-v1', 500]
  ]) {
    const quote = { currency, priceVersion, totalMinor, quoteId: 'a49c516f-f5ad-4126-8649-63f883716a01' };
    const request = { brandId, userId: 'user_RegionalOwner', quote, providerOrderId: 'order_Regional' };
    const valid = { id: request.providerOrderId, entity: 'order', amount_paid: 0, amount_due: totalMinor, amount: totalMinor,
      currency, receipt: quote.quoteId, status: 'created', attempts: 0, created_at: 1800000000,
      notes: { teviq_workspace_id: brandId, teviq_credit_price_version: priceVersion } };
    const env = { ...flags, REGIONAL_PREPAID_QUOTE_TEST_ENABLED: 'true', REGIONAL_PREPAID_QUOTE_TEST_BRAND: brandId,
      REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED: 'true' };
    const reads = [];
    const writes = [];
    let current = valid;
    const deps = { env, gateway: { keyId: flags.RAZORPAY_KEY_ID, async order(id) {
      reads.push(id); return current;
    } }, db: { async rpc(name, args) { writes.push([name, args]); return { data: 'bound' }; } } };
    await assert.rejects(bindRegionalPrepaidOrder(request, { ...deps, env: { ...env, NODE_ENV: 'production' } }),
      /regional_prepaid_order_binding_unavailable/);
    assert.deepEqual(reads, []);
    for (const mismatch of [{ status: 'paid' }, { attempts: 1 }, { receipt: 'other' }, { currency: 'EUR' },
      { amount_due: 0 }, { checkout: { partial_payment: true } }, { notes: { ...valid.notes, teviq_workspace_id: 'other' } }]) {
      current = { ...valid, ...mismatch };
      assert.equal(await bindRegionalPrepaidOrder(request, deps), 'provider_order_mismatch');
    }
    assert.deepEqual(writes, []);
    current = valid;
    assert.equal(await bindRegionalPrepaidOrder(request, deps), 'bound');
    assert.deepEqual(writes, [['bind_reviewed_regional_prepaid_order', {
      p_brand: brandId, p_actor: request.userId, p_id: quote.quoteId, p_provider_order: request.providerOrderId,
      p_currency: currency, p_price_version: priceVersion, p_total_minor: totalMinor, p_created_epoch: valid.created_at
    }]]);
  }
});

test('an ambiguous regional order dispatch is recovered by receipt without a second provider create', async () => {
  const { prepareRegionalPrepaidOrder } = require('../services/regionalPrepaidOrderBinding.service');
  const request = { brandId, userId: 'user_RegionalOwner', requestId: 'a49c516f-f5ad-4126-8649-63f883716a01' };
  const quote = { quoteId: request.requestId, currency: 'USD', priceVersion: 'credit-recharge-usd-v1', totalMinor: 500 };
  const env = { ...flags, REGIONAL_PREPAID_QUOTE_TEST_ENABLED: 'true', REGIONAL_PREPAID_QUOTE_TEST_BRAND: brandId,
    REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED: 'true', REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED: 'true' };
  const order = { id: 'order_Recovered', receipt: request.requestId, entity: 'order', status: 'created',
    amount: 500, amount_due: 500, amount_paid: 0, attempts: 0, currency: 'USD', created_at: 1800000000,
    notes: { teviq_workspace_id: brandId, teviq_credit_price_version: quote.priceVersion } };
  let state = 'claimed';
  let matches = [];
  let creates = 0;
  let inspections = 0;
  const gateway = {
    keyId: flags.RAZORPAY_KEY_ID,
    async createRegionalPrepaidOrder(args) {
      creates++;
      assert.deepEqual(args, { workspaceId: brandId, quoteId: quote.quoteId, currency: 'USD',
        totalMinor: 500, priceVersion: quote.priceVersion });
      throw new Error('response lost after provider accepted request');
    },
    async findOrdersByReceipt(id) { assert.equal(id, quote.quoteId); return matches; },
    async order(id) { inspections++; assert.equal(id, order.id); return order; }
  };
  const db = { async rpc(name, args) {
    if (name === 'claim_regional_prepaid_provider_order') {
      assert.deepEqual(args, { p_brand: brandId, p_actor: request.userId, p_id: quote.quoteId, p_test_key_id: gateway.keyId });
      const status = state;
      if (state === 'claimed') state = 'recover';
      return { data: { status, quote, claimedEpoch: order.created_at, dispatchBefore: new Date(Date.now() + 60000).toISOString() } };
    }
    assert.equal(name, 'bind_reviewed_regional_prepaid_order');
    assert.equal(args.p_provider_order, order.id);
    state = 'already_bound';
    return { data: 'bound' };
  } };
  const deps = { db, gateway, env };
  await assert.rejects(prepareRegionalPrepaidOrder(request, { ...deps, env: { ...env, REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED: 'false' } }),
    /regional_prepaid_order_creation_unavailable/);
  assert.equal(await prepareRegionalPrepaidOrder(request, deps), 'order_recovery_pending');
  assert.equal(await prepareRegionalPrepaidOrder(request, deps), 'order_recovery_pending');
  matches = [order, { ...order, id: 'order_Duplicate' }];
  assert.equal(await prepareRegionalPrepaidOrder(request, deps), 'provider_order_conflict');
  assert.equal(inspections, 0);
  matches = [order];
  assert.equal(await prepareRegionalPrepaidOrder(request, deps), 'bound');
  assert.equal(await prepareRegionalPrepaidOrder(request, deps), 'already_bound');
  assert.equal(creates, 1);
  assert.equal(inspections, 1);
});

test('a regional checkout order is inspected only for current eligibility and rechecked after provider latency', async () => {
  const { readRegionalPrepaidCheckout } = require('../services/regionalPrepaidOrderBinding.service');
  const requestId = 'a49c516f-f5ad-4126-8649-63f883716a01';
  const userId = 'user_RegionalOwner';
  const env = { ...flags, REGIONAL_PREPAID_QUOTE_TEST_ENABLED: 'true', REGIONAL_PREPAID_QUOTE_TEST_BRAND: brandId,
    REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED: 'true', REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_CHECKOUT_ELIGIBILITY_TEST_ENABLED: 'true' };
  const checkout = {
    quoteId: requestId, providerOrderId: 'order_Eligibility', currency: 'INR', priceVersion: 'credit-recharge-inr-v2',
    totalMinor: 11800, accessMode: 'paid', checkoutBefore: new Date(Date.now() + 60000).toISOString()
  };
  const order = {
    id: checkout.providerOrderId, entity: 'order', receipt: requestId, status: 'created', attempts: 0, amount_paid: 0,
    amount: 11800, amount_due: 11800, currency: 'INR', created_at: 1800000000,
    notes: { teviq_workspace_id: brandId, teviq_credit_price_version: checkout.priceVersion }
  };
  let databaseReads = [];
  let inspected = 0;
  let observed = order;
  const deps = {
    env,
    gateway: { keyId: env.RAZORPAY_KEY_ID, async order(id) { assert.equal(id, order.id); inspected++; return observed; } },
    db: { async rpc(name, args) {
      assert.equal(name, 'read_eligible_regional_prepaid_checkout');
      assert.deepEqual(args, { p_brand: brandId, p_actor: userId, p_quote: requestId, p_test_key_id: env.RAZORPAY_KEY_ID });
      assert.ok(databaseReads.length, 'Unexpected database read');
      return { data: databaseReads.shift() };
    } }
  };
  const request = { brandId, userId, requestId };
  assert.equal(await readRegionalPrepaidCheckout(request, { ...deps, env: { ...env, NODE_ENV: 'production' } }), null);
  databaseReads = [null];
  assert.equal(await readRegionalPrepaidCheckout(request, deps), null);
  assert.equal(inspected, 0);
  databaseReads = [checkout, null];
  assert.equal(await readRegionalPrepaidCheckout(request, deps), null);
  assert.equal(inspected, 1);
  databaseReads = [checkout, { ...checkout, accessMode: 'grace' }];
  assert.equal((await readRegionalPrepaidCheckout(request, deps)).accessMode, 'grace');
  databaseReads = [checkout, checkout];
  observed = { ...order, amount: 11799 };
  assert.equal(await readRegionalPrepaidCheckout(request, deps), null);
  databaseReads = [checkout, { ...checkout, checkoutBefore: new Date(Date.now() - 1).toISOString() }];
  observed = order;
  assert.equal(await readRegionalPrepaidCheckout(request, deps), null);
});

test('regional paid-cycle reconciliation requires exact signed invoice, mandate and original currency', async () => {
  const { recordRegionalPaidCycle } = require('../services/regionalPaidCycle.service');
  const env = { ...flags, REGIONAL_PAID_CYCLE_TEST_ENABLED: 'true', REGIONAL_PAID_CYCLE_TEST_BRAND: brandId };
  const start = 1800000000;
  const mandate = { providerSubscriptionId: 'sub_RegionalUSD', providerPlanId: 'plan_RegionalUSD', currency: 'USD',
    totalMinor: 2099, firstDebitAt: new Date(start * 1000).toISOString() };
  const signedReceipt = { providerSubscriptionId: mandate.providerSubscriptionId, paymentId: 'pay_RegionalUSD',
    invoiceId: 'inv_RegionalUSD', reference: 'signed-regional-fixture' };
  const invoice = {
    id: signedReceipt.invoiceId, entity: 'invoice', subscription_id: mandate.providerSubscriptionId,
    payment_id: signedReceipt.paymentId, order_id: 'order_RegionalUSD', status: 'paid', currency: 'USD',
    amount: 2099, amount_paid: 2099, amount_due: 0, billing_start: start, billing_end: start + 30 * 86400, paid_at: start + 60
  };
  const payment = { id: signedReceipt.paymentId, entity: 'payment', invoice_id: invoice.id, order_id: invoice.order_id,
    status: 'captured', currency: 'USD', amount: 2099, captured: true, amount_refunded: 0, refund_status: null };
  const calls = [];
  let checkedInvoice = invoice;
  let disputes = [];
  const deps = {
    env,
    gateway: {
      keyId: env.RAZORPAY_KEY_ID,
      async get(id) {
        return { id, entity: 'subscription', plan_id: mandate.providerPlanId, quantity: 1, start_at: start,
          notes: { teviq_workspace_id: brandId } };
      },
      async invoice(id) { assert.equal(id, signedReceipt.invoiceId); return checkedInvoice; },
      async payment(id) { assert.equal(id, signedReceipt.paymentId); return payment; }
    },
    adjustments: {
      keyId: env.RAZORPAY_KEY_ID,
      async refundsForPayment() { return []; },
      async disputesForPayment() { return disputes; }
    },
    db: { async rpc(name, args) { calls.push([name, args]); return { data: 'recorded' }; } }
  };
  const input = { brandId, mandate, signedReceipt };
  await assert.rejects(recordRegionalPaidCycle(input, { ...deps, env: { ...env, NODE_ENV: 'production' } }),
    /regional_paid_cycle_unavailable/);
  checkedInvoice = { ...invoice, currency: 'INR' };
  await assert.rejects(recordRegionalPaidCycle(input, deps), /invoice_requires_review/);
  checkedInvoice = invoice;
  disputes = [{ id: 'disp_RegionalUSD' }];
  await assert.rejects(recordRegionalPaidCycle(input, deps), /regional_paid_cycle_evidence_invalid/);
  assert.deepEqual(calls, []);
  disputes = [];
  assert.equal(await recordRegionalPaidCycle(input, deps), 'recorded');
  assert.deepEqual(calls, [['record_verified_regional_paid_cycle', {
    p_brand: brandId, p_subscription: mandate.providerSubscriptionId, p_payment: payment.id, p_invoice: invoice.id,
    p_currency: 'USD', p_total_minor: 2099, p_start: new Date(start * 1000).toISOString(),
    p_end: new Date(invoice.billing_end * 1000).toISOString(), p_paid_at: new Date(invoice.paid_at * 1000).toISOString(),
    p_receipt: signedReceipt.reference
  }]]);
});

test('regional mandate provisioning binds the reviewed owner consent and exact Test Mode authorization', async () => {
  const { provisionRegionalMandate } = require('../services/regionalMandateProvisioning.service');
  const reviewId = 'a49c516f-f5ad-4126-8649-63f883716a01';
  const operatorId = 'user_PlatformOwner';
  const setup = 1800000000;
  const review = {
    reviewId, providerSubscriptionId: 'sub_ReviewedRegional', providerPlanId: 'plan_ReviewedRegional',
    providerCustomerId: 'cust_ReviewedRegional', authorizationPaymentId: 'pay_ReviewedRegional',
    authorizationOrderId: 'order_ReviewedRegional', authorizationMinor: 1, currency: 'USD',
    setupAt: new Date(setup * 1000).toISOString(), authorizedAt: new Date((setup + 1800) * 1000).toISOString(),
    firstDebitAt: new Date((setup + 78 * 3600) * 1000).toISOString()
  };
  const input = { brandId, operatorId, reviewId };
  const env = { ...flags, REGIONAL_MANDATE_PROVISIONING_TEST_ENABLED: 'true', REGIONAL_MANDATE_PROVISIONING_TEST_BRAND: brandId };
  const remote = {
    id: review.providerSubscriptionId, entity: 'subscription', plan_id: review.providerPlanId,
    customer_id: review.providerCustomerId, quantity: 1, status: 'authenticated', paid_count: 0,
    created_at: setup, start_at: setup + 78 * 3600, notes: { teviq_workspace_id: brandId }
  };
  const payment = {
    id: review.authorizationPaymentId, entity: 'payment', order_id: review.authorizationOrderId, customer_id: review.providerCustomerId,
    status: 'captured', captured: true, amount: 1, amount_refunded: 0, currency: 'USD', created_at: setup + 1700
  };
  let readStatus = 'ready';
  let verifiedPayment = payment;
  let verifiedRemote = remote;
  let reads = 0;
  let provisionError;
  const mutations = [];
  const db = { async rpc(name, args) {
    if (name === 'read_reviewed_regional_mandate_setup') return { data: { status: readStatus, review } };
    assert.equal(name, 'provision_reviewed_regional_paid_mandate');
    mutations.push(args);
    return provisionError ? { error: provisionError } : { data: 'provisioned' };
  } };
  const gateway = {
    keyId: env.RAZORPAY_KEY_ID,
    async get(id) { assert.equal(id, remote.id); reads++; return verifiedRemote; },
    async payment(id) { assert.equal(id, payment.id); reads++; return verifiedPayment; }
  };
  const deps = { env, db, gateway };
  await assert.rejects(provisionRegionalMandate(input, { ...deps, env: { ...env, NODE_ENV: 'production' } }),
    /regional_mandate_provisioning_unavailable/);
  readStatus = 'operator_unavailable';
  assert.equal(await provisionRegionalMandate(input, deps), 'operator_unavailable');
  assert.equal(reads, 0);
  readStatus = 'ready';
  verifiedPayment = { ...payment, currency: 'INR' };
  assert.equal(await provisionRegionalMandate(input, deps), 'provider_evidence_mismatch');
  verifiedPayment = payment;
  verifiedRemote = { ...remote, paid_count: 1 };
  assert.equal(await provisionRegionalMandate(input, deps), 'provider_evidence_mismatch');
  assert.deepEqual(mutations, []);
  verifiedRemote = remote;
  assert.equal(await provisionRegionalMandate(input, deps), 'provisioned');
  assert.deepEqual(mutations, [{ p_brand: brandId, p_operator: operatorId, p_review: reviewId, p_verified_review: review }]);
  provisionError = { code: 'PT409', message: 'regional_trial_window_elapsed' };
  assert.equal(await provisionRegionalMandate(input, deps), 'regional_trial_window_elapsed');
  provisionError = { code: 'PT409', message: 'unrelated_conflict' };
  await assert.rejects(provisionRegionalMandate(input, deps), /regional_mandate_provisioning_unconfirmed/);
});

test('regional renewal observations require matching provider lifecycle and an exact unpaid invoice', async () => {
  const { recordRegionalRenewalEvidence } = require('../services/regionalRenewalEvidence.service');
  const env = { ...flags, REGIONAL_RENEWAL_EVIDENCE_TEST_ENABLED: 'true', REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND: brandId };
  const boundary = Math.floor(Date.now() / 1000) - 600;
  const start = boundary - 30 * 86400;
  const mandate = {
    providerSubscriptionId: 'sub_RegionalGrace', providerPlanId: 'plan_RegionalGrace', currency: 'USD', totalMinor: 2099,
    firstDebitAt: new Date(start * 1000).toISOString(), paidThrough: new Date(boundary * 1000).toISOString()
  };
  const signedReceipt = { event: 'subscription.pending', providerSubscriptionId: mandate.providerSubscriptionId,
    digest: 'a'.repeat(64), createdAt: boundary + 10 };
  const request = { brandId, mandate, signedReceipt };
  const unpaidInvoice = { id: 'inv_RegionalGrace', subscription_id: mandate.providerSubscriptionId,
    status: 'issued', currency: 'USD', amount: 2099, amount_due: 2099, amount_paid: 0,
    paid_at: null, billing_start: boundary, billing_end: boundary + 30 * 86400 };
  let remoteStatus = 'pending';
  let invoice = { ...unpaidInvoice, currency: 'INR' };
  let invoiceReads = 0;
  const calls = [];
  const deps = {
    env,
    gateway: {
      keyId: env.RAZORPAY_KEY_ID,
      async get() {
        return { entity: 'subscription', id: mandate.providerSubscriptionId, plan_id: mandate.providerPlanId,
          quantity: 1, status: remoteStatus, start_at: start, notes: { teviq_workspace_id: brandId } };
      },
      async invoices() { invoiceReads++; return { items: [invoice], complete: true }; }
    },
    db: { async rpc(name, args) { calls.push([name, args]); return { data: 'recorded' }; } }
  };
  await assert.rejects(recordRegionalRenewalEvidence(request, deps), /regional_renewal_evidence_invalid/);
  invoice = unpaidInvoice;
  remoteStatus = 'active';
  await assert.rejects(recordRegionalRenewalEvidence(request, deps), /regional_renewal_evidence_invalid/);
  assert.deepEqual(calls, []);
  remoteStatus = 'pending';
  assert.equal(await recordRegionalRenewalEvidence(request, deps), 'recorded');
  assert.deepEqual(calls[0], ['record_verified_regional_renewal_observation', {
    p_brand: brandId, p_subscription: mandate.providerSubscriptionId, p_status: 'pending',
    p_at: new Date(signedReceipt.createdAt * 1000).toISOString(), p_digest: signedReceipt.digest,
    p_invoice: invoice.id, p_currency: 'USD', p_total_minor: 2099, p_cycle_start: mandate.paidThrough
  }]);
  remoteStatus = 'cancelled';
  assert.equal(await recordRegionalRenewalEvidence({ ...request,
    signedReceipt: { ...signedReceipt, event: 'subscription.cancelled', digest: 'b'.repeat(64) }
  }, deps), 'recorded');
  assert.equal(invoiceReads, 3);
  assert.equal(calls[1][1].p_status, 'cancelled');
  assert.equal(calls[1][1].p_invoice, null);
});

test('regional consent and payment evidence are current-owner scoped without opening legacy checkout', async t => {
  fixture(t, { REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true', REGIONAL_CREDIT_CONTRACT_TEST_BRAND: brandId,
    REGIONAL_MANDATE_CONSENT_TEST_ENABLED: 'false', REGIONAL_PAID_HISTORY_TEST_ENABLED: 'false',
    REGIONAL_PAID_HISTORY_TEST_BRAND: brandId, SUPABASE_SERVICE_ROLE_KEY: 'fixture', CLERK_SECRET_KEY: 'sk_test_fixture' });
  const owner = 'user_RegionalOwner';
  let scopedBrand = brandId;
  let currentOwner = owner;
  let terms = { reviewId: 'bc01c27f-6818-4fce-90e0-8871eb71cbae', consentVersion: 'regional-mandate-v1',
    countryCode: 'BR', priceVersion: 'credit-subscription-usd-v1', currency: 'USD', netMinor: 1999, taxMinor: 100,
    totalMinor: 2099, authorizationMinor: 50, authorizationWindowHours: 6,
    trialHoursFromVerifiedAuthorization: 72, firstDebitHoursFromSetup: 78 };
  let reviewedTerms = null;
  let recorded;
  let postRpcOwnerTransfer = false;
  const calls = [];
  const payment = { currency: 'INR', netMinor: 99900, taxMinor: 0, totalMinor: 99900,
    periodStart: '2026-12-22T00:00:00Z', periodEnd: '2027-01-22T00:00:00Z', paidAt: '2026-12-22T00:01:00Z' };
  let historyCurrency = payment.currency;
  const db = {
    async rpc(name, args) {
      if (name === 'workspace_team_role') return { data: args.p_user_id === currentOwner ? 'owner' : 'admin' };
      calls.push(name);
      assert.deepEqual({ p_brand: args.p_brand, p_actor: args.p_actor }, { p_brand: scopedBrand, p_actor: owner });
      if (name === 'read_regional_mandate_consent_status') {
        if (postRpcOwnerTransfer) currentOwner = 'user_RegionalNewOwner';
        return { data: reviewedTerms && { terms: reviewedTerms, accepted: isDeepStrictEqual(recorded, reviewedTerms) } };
      }
      if (name === 'read_owner_regional_payment_evidence') {
        if (postRpcOwnerTransfer) currentOwner = 'user_RegionalNewOwner';
        return { data: { payments: [{ ...payment, currency: historyCurrency, providerReceipt: 'private-fixture' }],
          hasOlderPayments: false } };
      }
      assert.equal(name, 'accept_reviewed_regional_mandate_consent');
      if (args.p_terms.taxMinor !== terms.taxMinor) return { data: 'consent_mismatch' };
      assert.deepEqual(args.p_terms, terms);
      if (recorded) return { data: 'already_accepted' };
      recorded = args.p_terms;
      return { error: new Error('response lost after acceptance') };
    }
  };
  t.mock.method(require('@supabase/supabase-js'), 'createClient', () => db);
  t.mock.method(billing, 'dependencies', () => ({ db, get gateway() {
    assert.fail('Saving mandate consent must not use the provider gateway');
  } }));
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { sessionType: 'clerk', userId: req.get('x-test-user') };
    next();
  });
  const permissionPath = require.resolve('../middleware/workspacePermission.middleware');
  const routesPath = require.resolve('../routes/subscriptions.routes');
  const cachedPermission = require.cache[permissionPath];
  const cachedRoutes = require.cache[routesPath];
  delete require.cache[permissionPath];
  delete require.cache[routesPath];
  t.after(() => {
    require.cache[permissionPath] = cachedPermission;
    require.cache[routesPath] = cachedRoutes;
  });
  app.use(require(routesPath));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const action = ({ actor = owner, workspace = brandId, body } = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}/${workspace}/regional-checkout/mandate-consent`, {
      method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
      headers: { 'x-test-user': actor, 'content-type': 'application/json' }, signal: AbortSignal.timeout(5000)
    });

  assert.equal((await action()).status, 404);
  process.env.REGIONAL_MANDATE_CONSENT_TEST_ENABLED = 'true';
  assert.equal((await action({ actor: 'user_FormerOwner' })).status, 403);
  assert.equal((await action({ workspace: 'other-workspace' })).status, 404);
  assert.equal((await action({ body: { terms, providerSubscriptionId: 'sub_Fixture' } })).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await action()).status, 404);
  reviewedTerms = terms;
  const offered = await action();
  assert.equal(offered.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await offered.json(), { terms, accepted: false, checkoutAvailable: false });
  assert.equal((await action({ body: { terms: { ...terms, taxMinor: 0 } } })).status, 409);
  assert.equal(recorded, undefined);
  const uncertain = await action({ body: { terms } });
  assert.equal(uncertain.status, 503);
  assert.equal(uncertain.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await (await action()).json(), { terms, accepted: true, checkoutAvailable: false });
  assert.deepEqual(await (await action({ body: { terms } })).json(), { status: 'already_accepted', checkoutAvailable: false });
  postRpcOwnerTransfer = true;
  assert.equal((await action()).status, 403);
  assert.equal((await action({ body: { terms } })).status, 403);

  // The synthetic owner can recover consent while all legacy writes stay disabled.
  process.env.BILLING_TEST_ENABLED = 'false';
  scopedBrand = 'teviq-billing-qa-5b5960340dba';
  process.env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND = scopedBrand;
  currentOwner = owner;
  postRpcOwnerTransfer = false;
  terms = { ...terms, countryCode: 'IN', currency: 'INR', priceVersion: 'credit-subscription-inr-v2',
    netMinor: 99_900, taxMinor: 0, totalMinor: 99_900 };
  reviewedTerms = recorded = terms;
  process.env.CLERK_SECRET_KEY = 'sk_live_fixture';
  assert.equal((await action({ workspace: scopedBrand })).status, 503);
  process.env.CLERK_SECRET_KEY = 'sk_test_fixture';
  assert.equal((await action()).status, 503);
  assert.equal((await action({ workspace: scopedBrand, actor: 'user_FormerOwner' })).status, 403);
  assert.deepEqual(await (await action({ workspace: scopedBrand })).json(),
    { terms, accepted: true, checkoutAvailable: false });
  const legacy = await fetch(`http://127.0.0.1:${server.address().port}/${scopedBrand}`, {
    method: 'POST', headers: { 'x-test-user': owner, 'content-type': 'application/json' }, body: '{}'
  });
  assert.equal(legacy.status, 503);
  const accessUrl = `http://127.0.0.1:${server.address().port}/${scopedBrand}/owner-access`;
  const allowedAccess = await fetch(accessUrl, { headers: { 'x-test-user': owner } });
  assert.equal(allowedAccess.status, 200);
  assert.equal(allowedAccess.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await allowedAccess.json(), { billingMode: 'regional-inr-qa' });
  assert.equal((await fetch(accessUrl, { headers: { 'x-test-user': 'user_FormerOwner' } })).status, 403);
  assert.equal((await fetch(accessUrl.replace(scopedBrand, 'other-workspace'), {
    headers: { 'x-test-user': owner }
  })).status, 503);
  const setupDisabled = await fetch(`http://127.0.0.1:${server.address().port}/${scopedBrand}/regional-checkout/mandate-setup`, {
    method: 'POST', headers: { 'x-test-user': owner, 'content-type': 'application/json' },
    body: JSON.stringify({ requestId: terms.reviewId, reviewId: terms.reviewId })
  });
  assert.equal(setupDisabled.status, 404);

  // Selecting the fresh, verified synthetic fixture does not give both QA
  // workspaces or a similarly named unreviewed fixture checkout access.
  const priorQa = scopedBrand;
  const nextQa = 'teviq-billing-qa-7c1dd417ec11';
  scopedBrand = nextQa;
  process.env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND = nextQa;
  const nextAccessUrl = accessUrl.replace(priorQa, nextQa);
  assert.equal((await fetch(nextAccessUrl, { headers: { 'x-test-user': owner } })).status, 200);
  assert.equal((await fetch(accessUrl, { headers: { 'x-test-user': owner } })).status, 503);
  process.env.REGIONAL_PAID_HISTORY_TEST_BRAND = nextQa;
  const evidenceUrl = nextAccessUrl.replace('/owner-access', '/regional-payment-evidence');
  const readEvidence = (actor = owner) => fetch(evidenceUrl, { headers: { 'x-test-user': actor } });
  const priorReads = calls.length;
  assert.equal((await readEvidence()).status, 404);
  process.env.REGIONAL_PAID_HISTORY_TEST_ENABLED = 'true';
  assert.equal((await readEvidence('user_FormerOwner')).status, 403);
  assert.equal((await fetch(evidenceUrl.replace(nextQa, priorQa), { headers: { 'x-test-user': owner } })).status, 503);
  assert.equal(calls.length, priorReads);
  const evidence = await readEvidence();
  assert.equal(evidence.status, 200);
  assert.equal(evidence.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await evidence.json(), { payments: [payment], hasOlderPayments: false });
  historyCurrency = 'USD';
  assert.equal((await readEvidence()).status, 503);
  historyCurrency = 'INR';
  postRpcOwnerTransfer = true;
  assert.equal((await readEvidence()).status, 403);
  currentOwner = owner;
  postRpcOwnerTransfer = false;
  assert.equal(process.env.BILLING_TEST_ENABLED, 'false');
  const unreviewed = 'teviq-billing-qa-000000000001';
  process.env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND = unreviewed;
  assert.equal((await fetch(nextAccessUrl.replace(nextQa, unreviewed), {
    headers: { 'x-test-user': owner }
  })).status, 503);

});

test('INR setup is default-off, binds exact provider timestamps, and never recreates an uncertain attempt', async t => {
  const { setupInrMandate } = require('../services/inrMandateSetup.service');
  const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
  const qa = 'teviq-billing-qa-5b5960340dba';
  const actor = 'user_RegionalOwner';
  const requestId = 'a49c516f-f5ad-4126-8649-63f883716a01';
  const reviewId = 'bc01c27f-6818-4fce-90e0-8871eb71cbae';
  const planId = 'plan_India72';
  const account = 'acc_India72';
  const env = {
    ...flags, BILLING_TEST_ENABLED: 'false', REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true',
    REGIONAL_CREDIT_CONTRACT_TEST_BRAND: qa, REGIONAL_MANDATE_CONSENT_TEST_ENABLED: 'true',
    REGIONAL_INR_MANDATE_SETUP_TEST_ENABLED: 'true', REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT: account,
    RAZORPAY_TEST_PLAN_IDS: JSON.stringify({ 'credit-subscription-inr-v2': planId })
  };
  fixture(t, env);
  const setupSeconds = Math.floor(Date.now() / 1000);
  const startAt = setupSeconds + 72 * 3600, expireBy = setupSeconds + 6 * 3600;
  const iso = seconds => new Date(seconds * 1000).toISOString();
  const setup = {
    requestId, setupAt: iso(setupSeconds), firstDebitAt: iso(startAt), authorizationBefore: iso(expireBy),
    dispatchBefore: iso(expireBy), providerSubscriptionId: null,
    evidence: { ownerId: actor, contractTerms: { providerPlanId: planId }, providerTestAccountId: account,
      providerTestKeyId: env.RAZORPAY_KEY_ID }
  };
  const payload = {
    id: 'sub_India72', entity: 'subscription', status: 'created', plan_id: planId, quantity: 1, total_count: 12, paid_count: 0,
    has_scheduled_changes: false, created_at: setupSeconds, start_at: startAt, expire_by: expireBy,
    notes: { teviq_workspace_id: qa, teviq_mandate_setup_request_id: requestId }
  };
  let claimed = false, role = 'owner', networkError = false, readbackError = false, creates = 0, providerReads = 0, binds = 0;
  let listedSubscriptions = [], recoveryReads = 0;
  const gateway = createSubscriptionGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: 'fixture', async fetchImpl(url, opts) {
    providerReads++;
    if (url.endsWith('/plans/' + planId)) return { ok: true, json: async () => ({
      id: planId, entity: 'plan', period: 'monthly', interval: 1,
      item: { name: 'Teviq AI Credits INR v2 (Test)', amount: 99900, currency: 'INR' }
    }) };
    if (url.includes('/subscriptions?')) {
      assert.equal(opts.method, 'GET');
      assert.equal(opts.redirect, 'error');
      assert.deepEqual(Object.fromEntries(new URL(url).searchParams), { plan_id: planId, count: '100' });
      recoveryReads++;
      return { ok: true, json: async () => ({ entity: 'collection', count: listedSubscriptions.length, items: listedSubscriptions }) };
    }
    if (opts.method === 'POST') {
      creates++;
      assert.equal(opts.redirect, 'error');
      assert.deepEqual(JSON.parse(opts.body), {
        plan_id: planId, quantity: 1, total_count: 12, customer_notify: false,
        start_at: startAt, expire_by: expireBy, notes: payload.notes
      });
      if (networkError) throw new Error('lost provider response');
    } else {
      assert(url.endsWith('/subscriptions/' + payload.id));
      if (readbackError) throw new Error('lost readback response');
    }
    return { ok: true, json: async () => payload };
  } });
  const db = { async rpc(name, args) {
    if (name === 'workspace_team_role') return { data: role };
    assert.equal(args.p_test_key, gateway.keyId);
    assert.equal(args.p_test_account, account);
    if (name === 'claim_inr_mandate_setup') {
      const status = claimed ? 'recover_only' : 'claimed';
      claimed = true;
      return { data: { status, setup } };
    }
    assert.equal(name, 'bind_inr_mandate_setup_subscription');
    assert.equal(args.p_provider_created_at, setup.setupAt);
    assert.equal(args.p_provider_expire_by, setup.authorizationBefore);
    assert.equal(args.p_provider_start_at, setup.firstDebitAt);
    binds++;
    setup.providerSubscriptionId = args.p_subscription;
    return { data: 'bound' };
  } };
  const deps = { db, gateway, env };
  const input = { brandId: qa, userId: actor, requestId, reviewId };
  const resetAttempt = () => { claimed = false; setup.providerSubscriptionId = null; };

  assert.deepEqual(await setupInrMandate(input, {
    ...deps, env: { ...env, REGIONAL_INR_MANDATE_SETUP_TEST_ENABLED: 'false' }
  }), { status: 'setup_unavailable' });
  assert.deepEqual(await setupInrMandate({ ...input, brandId: 'other-workspace' }, deps), { status: 'setup_unavailable' });
  assert.deepEqual(await setupInrMandate(input, { ...deps, env: { ...env, NODE_ENV: 'production' } }), { status: 'setup_unavailable' });
  role = 'admin';
  await assert.rejects(setupInrMandate(input, deps), /workspace_access_denied/);
  assert.equal(providerReads, 0);
  role = 'owner';

  const first = await setupInrMandate(input, deps);
  assert.equal(first.status, 'ready');
  assert.equal(first.firstDebitAt, iso(startAt));
  assert.equal(first.authorizationBefore, iso(expireBy));
  assert.deepEqual(await setupInrMandate(input, deps), first);
  assert.equal(creates, 1);

  resetAttempt();
  payload.created_at++;
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  assert.equal(creates, 2);
  assert.equal(binds, 2);
  payload.created_at--;

  resetAttempt();
  networkError = true;
  await assert.rejects(setupInrMandate(input, deps), /lost provider response/);
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  assert.equal(creates, 3);
  assert.equal(binds, 2);

  listedSubscriptions = [payload, { ...payload, id: 'sub_Duplicate' }];
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  listedSubscriptions = [{ ...payload, notes: { ...payload.notes, teviq_workspace_id: 'foreign' } }];
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  listedSubscriptions = [payload, ...Array.from({ length: 99 }, (_, index) => ({
    ...payload, id: 'sub_Other' + index, notes: {}
  }))];
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });

  listedSubscriptions = [{ ...payload }];
  payload.total_count++;
  assert.deepEqual(await setupInrMandate(input, deps), { status: 'setup_unconfirmed' });
  payload.total_count--;
  assert.equal(binds, 2);
  assert.deepEqual(await setupInrMandate(input, deps), first);
  assert.equal(creates, 3);
  assert.equal(binds, 3);
  const discoveryReads = recoveryReads;
  assert.deepEqual(await setupInrMandate(input, deps), first);
  assert.equal(recoveryReads, discoveryReads);
  assert.equal(creates, 3);

  resetAttempt();
  networkError = false;
  readbackError = true;
  await assert.rejects(setupInrMandate(input, deps), /lost readback response/);
  assert.equal(setup.providerSubscriptionId, payload.id);
  readbackError = false;
  assert.deepEqual(await setupInrMandate(input, deps), first);
  assert.equal(creates, 4);
  assert.equal(binds, 6);
});

test('scoped INR prepaid checkout releases an exact ₹199 order only inside its approved owner window', async () => {
  const {
    isRegionalPrepaidQuoteTarget, scopedInrPrepaidCheckoutCapability, authorizeRegionalPrepaidCheckout,
    prepareRegionalPrepaidOrder
  } = require('../services/regionalPrepaidOrderBinding.service');
  const { regionalPrepaidCaptureWebhookConfig } = require('../services/regionalPrepaidScope.service');
  const { isRegionalOperatorPostingTarget } = require('../services/regionalRechargeReconciliation.service');
  const qa = 'teviq-billing-qa-5b5960340dba';
  const origin = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
  const quoteId = 'a864aba7-8252-443b-8a44-6f08774b9a92';
  const packageVersion = 'qa-inr-199-v1';
  const enabled = {
    NODE_ENV: 'staging', BILLING_TEST_ENABLED: 'false', SUPABASE_URL: origin, ISOLATED_TEST_SUPABASE_URL: origin,
    PRODUCTION_SUPABASE_URL: 'https://production-fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    WORKSPACE_TEAM_STAGING_ENABLED: 'true', PLATFORM_TEAM_STAGING_ENABLED: 'true',
    CREDIT_BILLING_OFFER_TEST_ENABLED: 'true', RAZORPAY_KEY_ID: 'rzp_test_Fixture', RAZORPAY_KEY_SECRET: 'fixture',
    REGIONAL_CREDIT_CONTRACT_TEST_ENABLED: 'true', REGIONAL_CREDIT_CONTRACT_TEST_BRAND: qa,
    REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT: 'acc_IndiaFixture',
    REGIONAL_INR_PREPAID_TEST_ENABLED: 'true', REGIONAL_INR_PREPAID_TEST_PACKAGE_VERSION: packageVersion,
    REGIONAL_INR_PREPAID_CHECKOUT_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_QUOTE_TEST_ENABLED: 'true', REGIONAL_PREPAID_QUOTE_TEST_BRAND: qa,
    REGIONAL_PREPAID_ORDER_BINDING_TEST_ENABLED: 'true', REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_CHECKOUT_ELIGIBILITY_TEST_ENABLED: 'true', REGIONAL_PREPAID_CHECKOUT_WINDOW_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED: 'true', REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_BRAND: qa,
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT: 'acc_IndiaFixture',
    REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET: 'regional-prepaid-fixture',
    REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_SECRET: 'regional-subscription-fixture',
    RAZORPAY_WEBHOOK_SECRET: 'legacy-fixture',
    REGIONAL_PREPAID_REVIEW_TEST_ENABLED: 'true', REGIONAL_PREPAID_REVIEW_TEST_BRAND: qa,
    REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED: 'true', REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED: 'true',
    REGIONAL_PREPAID_POSTING_TEST_ENABLED: 'true', REGIONAL_PREPAID_POSTING_TEST_BRAND: qa
  };
  const input = { brandId: qa, userId: 'user_RegionalOwner', requestId: quoteId };
  const checkoutBefore = new Date(Date.now() + 60 * 1000).toISOString();
  const eligibility = {
    quoteId, currency: 'INR', priceVersion: 'credit-recharge-inr-v3', totalMinor: 19900,
    accessMode: 'paid', checkoutBefore, providerOrderId: 'order_ScopedIndia'
  };
  let authorizedWindow = { accessMode: 'paid', checkoutBefore };
  let currentEligibility = eligibility;
  let claimedQuote = { quoteId, packageVersion, currency: 'INR', priceVersion: eligibility.priceVersion,
    netMinor: 19900, taxBasisPoints: 5, taxMinor: 10, totalMinor: 19910, creditTokens: 1000000 };
  let claimStatus = 'claimed';
  let providerOrderTerms = eligibility;
  const calls = [];
  const providerWrites = [];
  const gateway = {
    keyId: enabled.RAZORPAY_KEY_ID,
    async order(id) {
      calls.push('provider');
      return { id, entity: 'order', receipt: quoteId, currency: 'INR', amount: providerOrderTerms.totalMinor,
        amount_due: providerOrderTerms.totalMinor,
        status: 'created', amount_paid: 0, attempts: 0, created_at: Math.floor(Date.now() / 1000),
        notes: { teviq_workspace_id: qa, teviq_credit_price_version: providerOrderTerms.priceVersion } };
    },
    async createRegionalPrepaidOrder(input) {
      providerWrites.push(input);
      return { id: eligibility.providerOrderId };
    },
    async findOrdersByReceipt(id) {
      assert.equal(id, quoteId);
      return [{ id: eligibility.providerOrderId, receipt: quoteId }];
    }
  };
  const db = { async rpc(name, args) {
    calls.push(name);
    assert.equal(args.p_brand, qa);
    assert.equal(args.p_actor, input.userId);
    if (name === 'read_eligible_regional_prepaid_checkout') return { data: currentEligibility };
    if (name === 'claim_regional_prepaid_provider_order') return { data: { status: claimStatus,
      quote: claimedQuote,
      claimedEpoch: Math.floor(Date.now() / 1000), dispatchBefore: checkoutBefore } };
    if (name === 'bind_reviewed_regional_prepaid_order') {
      assert.equal(args.p_total_minor, providerOrderTerms.totalMinor);
      assert.equal(args.p_price_version, providerOrderTerms.priceVersion);
      return { data: 'bound' };
    }
    assert.equal(name, 'authorize_regional_prepaid_checkout');
    assert.equal(args.p_verified_order, eligibility.providerOrderId);
    return { data: authorizedWindow };
  } };
  const deps = { db, gateway };
  const run = env => authorizeRegionalPrepaidCheckout(input, { ...deps, env });

  assert.equal(isRegionalPrepaidQuoteTarget(qa, { ...enabled, REGIONAL_INR_PREPAID_TEST_ENABLED: 'false' }), false);
  assert.equal(isRegionalPrepaidQuoteTarget('foreign-qa', { ...enabled, REGIONAL_PREPAID_QUOTE_TEST_BRAND: 'foreign-qa' }), false);
  assert.equal(isRegionalPrepaidQuoteTarget(qa, { ...enabled, RAZORPAY_KEY_ID: 'rzp_live_X' }), false);
  assert.equal(isRegionalPrepaidQuoteTarget(qa, { ...enabled, REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ACCOUNT: 'acc_Other' }), false);
  assert.equal(isRegionalOperatorPostingTarget(qa, { ...enabled, PLATFORM_TEAM_STAGING_ENABLED: 'false' }), false);
  assert.equal(regionalPrepaidCaptureWebhookConfig({ ...enabled, REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_SECRET: 'regional-subscription-fixture' }), null);
  assert.deepEqual(scopedInrPrepaidCheckoutCapability(qa, enabled), { packageVersion, checkoutAvailable: true });
  for (const flag of ['REGIONAL_INR_PREPAID_TEST_ENABLED', 'REGIONAL_INR_PREPAID_CHECKOUT_TEST_ENABLED',
    'REGIONAL_PREPAID_ORDER_CREATE_TEST_ENABLED', 'REGIONAL_PREPAID_CAPTURE_WEBHOOK_TEST_ENABLED',
    'REGIONAL_PREPAID_REVIEW_TEST_ENABLED', 'REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED']) {
    assert.equal(await run({ ...enabled, [flag]: 'false' }), null);
  }
  assert.deepEqual(calls, []);

  const first = await run(enabled);
  assert.deepEqual(first, { checkoutAvailable: true, accessMode: 'paid', checkoutBefore,
    orderId: 'order_ScopedIndia', amountMinor: 19900, currency: 'INR', publicKeyId: enabled.RAZORPAY_KEY_ID });
  assert.deepEqual(await run(enabled), first);
  assert.deepEqual(calls.slice(0, 4), ['read_eligible_regional_prepaid_checkout', 'provider',
    'read_eligible_regional_prepaid_checkout', 'authorize_regional_prepaid_checkout']);

  authorizedWindow = { ...authorizedWindow, checkoutBefore: new Date(Date.parse(checkoutBefore) + 60000).toISOString() };
  assert.equal(await run(enabled), null);
  currentEligibility = { ...eligibility, totalMinor: 20000 };
  assert.equal(await run(enabled), null);
  assert.equal(await prepareRegionalPrepaidOrder(input, { ...deps, env: enabled }), 'quote_unavailable');
  assert.deepEqual(providerWrites, []);

  claimedQuote = { ...claimedQuote, taxBasisPoints: 0, taxMinor: 0, totalMinor: 19900 };
  assert.equal(await prepareRegionalPrepaidOrder(input, { ...deps, env: enabled }), 'bound');
  assert.deepEqual(providerWrites, [{ workspaceId: qa, quoteId, currency: 'INR',
    totalMinor: 19900, priceVersion: 'credit-recharge-inr-v3' }]);

  claimStatus = 'recover';
  providerOrderTerms = { ...eligibility, totalMinor: 20000, priceVersion: 'credit-recharge-inr-v2' };
  claimedQuote = { ...claimedQuote, packageVersion: 'qa-inr-200-v1', priceVersion: providerOrderTerms.priceVersion,
    netMinor: 20000, totalMinor: 20000 };
  assert.equal(await prepareRegionalPrepaidOrder(input, { ...deps, env: enabled }), 'bound');
  assert.equal(providerWrites.length, 1);
});
