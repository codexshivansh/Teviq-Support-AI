const assert = require('node:assert/strict');
const express = require('express');
const { findBillingIssues, recordBillingIssueAction } = require('../services/billingOperations.service');
const { requireInternalCronSecret } = require('../middleware/internalCron.middleware');
const service = require('../services/subscriptionBilling.service');
const scheduler = require('../services/billingTestScheduler.service');
const metadata = require('../services/clerkMetadata.service');
metadata.getUserPublicMetadata = async userId => ({ role: userId === 'admin' ? 'teviq_admin' : 'client' });

const now = Date.parse('2026-11-18T12:00:00Z');
const rows = [
  { id: '11111111-1111-4111-8111-111111111111', brand_id: 'review', currency: 'INR', provider_subscription_id: 'sub_fixture', provider_plan_id: 'plan_fixture', provider_status: 'active', trial_ends_at: '2026-11-17T00:00:00Z', review_required: true },
  { id: 'b', brand_id: 'cancel', provider_status: 'authenticated', trial_ends_at: '2026-11-19T00:00:00Z', cancel_requested_at: '2026-11-18T11:54:00Z' },
  { id: 'c', brand_id: 'unpaid', provider_status: 'authenticated', trial_ends_at: '2026-11-18T11:00:00Z' },
  { id: 'd', brand_id: 'authorize', provider_status: 'created', trial_ends_at: '2026-11-21T13:00:00Z' },
  { id: 'h', brand_id: 'late-authorize', provider_status: 'created', trial_ends_at: '2026-11-21T10:00:00Z' },
  { id: 'e', brand_id: 'paid', provider_status: 'active', trial_ends_at: '2026-11-17T00:00:00Z', paid_until: '2026-12-17T00:00:00Z' },
  { id: 'charged-after-cancel', brand_id: 'paid-cancelled', provider_status: 'cancelled', trial_ends_at: '2026-10-17T00:00:00Z', paid_until: '2026-12-17T00:00:00Z', cancelled_at: '2026-11-18T11:00:00Z', renewal_charge_review_required: true },
  { id: 'f', brand_id: 'cancelled', provider_status: 'cancelled', trial_ends_at: '2026-11-17T00:00:00Z', cancelled_at: '2026-11-16T00:00:00Z' },
  { id: 'g', brand_id: 'renewal', provider_status: 'active', trial_ends_at: '2026-10-17T00:00:00Z', paid_until: '2026-11-18T11:00:00Z' },
  { id: 'i', brand_id: 'last-cycle', provider_status: 'completed', trial_ends_at: '2026-10-17T00:00:00Z', paid_until: '2026-12-18T11:00:00Z' },
  { id: 'j', brand_id: 'halted', provider_status: 'halted', trial_ends_at: '2026-10-17T00:00:00Z', paid_until: '2026-12-18T11:00:00Z' },
  { id: 'k', brand_id: 'pending-renewal', provider_status: 'pending', trial_ends_at: '2026-10-17T00:00:00Z', paid_until: '2026-11-20T11:00:00Z' }
];
assert.deepEqual(findBillingIssues(rows, now).map(issue => issue.reason), [
  'manual_payment_review', 'cancellation_unconfirmed',
  'trial_ended_without_verified_paid_period', 'authorization_deadline_approaching',
  'authorization_window_missed',
  'manual_payment_review', 'paid_period_ended_without_verified_renewal', 'mandate_completed_before_paid_access_end',
  'renewal_mandate_halted', 'renewal_payment_pending'
]);

const reviewRows = findBillingIssues(rows, now).filter(issue => issue.reason === 'manual_payment_review');
assert.deepEqual(reviewRows.map(issue => issue.reviewHolds), [['payment'], ['renewal_charge']]);
assert.deepEqual(findBillingIssues([{ ...rows[0], renewal_charge_review_required: true,
  subscription_refund_review_required: true }], now)[0].reviewHolds,
['payment', 'renewal_charge', 'subscription_refund']);

const recordedActions = [];
const reviewQuote = '12345678-abcd-abcd-abcd-123456789012';
const upgradeReviews = [{
  quote_id:reviewQuote,subscription_id:'own-fixture',proration_outcome:'captured',
  paid_handoff_hold_reason:'customer_cancelled',paid_handoff_candidate_closed_at:null,recovery_review_at:null
}];
const pausedCapture = { quote_id:'12345678-abcd-abcd-abcd-123456789013', subscription_id:'paused-fixture',
  proration_outcome:'captured', applied_at:null };
let showPausedCapture=false;
const dispute = { id:'observation-1',provider_dispute_id:'disp_fixture',status:'open',phase:'fraud',
  amount_paise:900,amount_deducted_paise:null,observed_at:new Date(now).toISOString() };
const upgradeRefund = { provider_refund_id:'rfnd_fixture',provider_payment_id:'pay_fixture',
  amount_paise:100,currency:'INR',recorded_at:new Date(now).toISOString() };
const autoTopupReviews = [{
  id: '12345678-abcd-abcd-abcd-123456789111', brand_id: 'owner-brand', currency: 'INR', total_paise: 59000,
  provider_order_id: 'order_Topup', provider_payment_id: 'pay_Topup', financial_review_reason: 'processed_refund',
  financial_review_at: new Date(now).toISOString(), completed_at: new Date(now).toISOString(),
  dispatch_claimed_at: new Date(now - 1000).toISOString()
}];
const topupAdjustment = { provider_id:'rfnd_TopupEvidence', provider_payment_id:'pay_Topup', kind:'refund', amount_paise:100 };
const unresolvedCheckout = {
  provider_order_id: 'order_ExpiredCheckout', checkout_expires_at: '2026-11-18T11:00:00.000Z',
  mandate_expires_at: '2026-12-18T11:00:00.000Z'
};
let checkoutReviews = [unresolvedCheckout];
const paidRecharge = { id:'77777777-1111-4111-8111-777777777777', brand_id:'wallet-qa', status:'paid',
  net_paise:10000, tax_paise:1800, total_paise:11800, currency:'INR', review_required:false,
  provider_order_id:'order_WalletPaid', provider_payment_id:'pay_WalletPaid', refund_reversed_at:null };
let providerHistory = {items:[],complete:true};
let providerPayment;
let providerRecord = { id: 'sub_fixture', plan_id: 'plan_fixture', quantity: 1, status: 'active', start_at: Date.parse(rows[0].trial_ends_at)/1000 };
let schedulerRows = [{ id: 'bound-mandate' }, { id: 'ambiguous-create' }];
const reconciledRows = [];
const issueCandidates = rows.filter(row => !row.cancelled_at || row.review_required ||
  row.renewal_charge_review_required || row.subscription_refund_review_required);
service.dependencies = () => ({ gateway: { get: async () => providerRecord, invoices: async () => providerHistory, payment: async () => providerPayment }, db: {
  rpc(name, args) {
    if (name === 'billing_provider_subscription_candidates') {
      if (!args.p_for_issues) {
        assert.deepEqual(args, { p_limit: 25, p_for_issues: false });
        return Promise.resolve({ data: schedulerRows });
      }
      assert.deepEqual(args, { p_limit: 201, p_for_issues: true });
      return {
        select(columns) {
          assert.doesNotMatch(columns, /\*|owner_user_id|provider_subscription_id/);
          return Promise.resolve({ data: issueCandidates });
        }
      };
    }
    if (name === 'list_paid_upgrade_mandates') {
      assert.deepEqual(args, { p_subscription: rows[0].id, p_provider: null });
      return { data: [] };
    }
    assert.equal(name, 'wallet_alert_delivery_review');
    assert.deepEqual(args, { p_brand: 'email-fixture' });
    return { data: { alerts: [{ status: 'accepted', delivery_status: 'bounced' }], truncated: false } };
  }, from(table) {
  if (table === 'ai_wallet_auto_topup_registrations') {
    const filters = [];
    const query = {
      select(columns) {
        assert.equal(columns, 'provider_order_id,checkout_expires_at,mandate_expires_at,ai_wallet_auto_topup_consents!inner(brand_id)');
        return this;
      },
      eq(...filter) { filters.push(['eq',...filter]); return this; },
      is(...filter) { filters.push(['is',...filter]); return this; },
      not(...filter) { filters.push(['not',...filter]); return this; },
      lte(...filter) { filters.push(['lte',...filter]); return this; },
      gt(...filter) { filters.push(['gt',...filter]); return this; },
      order() { return this; },
      async limit(limit) {
        assert.equal(limit,51);
        const at = new Date(now).toISOString();
        assert.deepEqual(filters,[
          ['eq','checkout_kind','standard_checkout'],['eq','ai_wallet_auto_topup_consents.brand_id','qa-mandate-brand'],
          ['not','checkout_opened_at','is',null],['not','ai_wallet_auto_topup_consents.disabled_at','is',null],
          ['is','ai_wallet_auto_topup_consents.verified_at',null],['is','ai_wallet_auto_topup_consents.provider_revoked_at',null],
          ['is','late_token_closed_at',null],['lte','checkout_expires_at',at],['gt','mandate_expires_at',at]
        ]);
        return { data: checkoutReviews };
      }
    };
    return query;
  }
  return {
  select(columns) {
    if (table === 'ai_wallet_auto_topup_reservations') {
      assert.doesNotMatch(columns,/consent_id|provider_customer_id|provider_token_id|recovery_lease_id/);
    }
    return this;
  }, order() { return this; }, is() { return this; }, lt() { return this; },
  not(...filter) { assert.deepEqual(filter, ['financial_review_at', 'is', null]); return this; },
  or(filter) {
    if (table==='ai_wallet_auto_topup_reservations') {
      assert.equal(filter,'and(financial_review_at.not.is.null,financial_resolved_at.is.null),and(completed_at.is.null,released_at.is.null,recovery_review_at.not.is.null)');
      return this;
    }
    if (table==='billing_paid_upgrade_intents') {
      const recoveryFilter='recovery_review_at.not.is.null,paid_handoff_hold_at.not.is.null,proration_financial_review_at.not.is.null,proration_partial_review_at.not.is.null';
      this.includePausedCapture=filter!==recoveryFilter;
      if (this.includePausedCapture) assert.equal(filter,`${recoveryFilter},and(proration_outcome.eq.captured,applied_at.is.null)`);
      if (showPausedCapture) assert.equal(this.includePausedCapture,true);
      return this;
    }
    assert.fail('Unexpected filter on ' + table);
  },
  eq(field, id) { (this.filters ||= {})[field] = id; this.id = id; return this; },
  maybeSingle() {
    if (table === 'ai_wallet_recharges') {
      assert.equal(this.filters.brand_id, 'wallet-qa');
      const matches = Object.entries(this.filters).every(([field, value]) => paidRecharge[field] === value);
      return Promise.resolve({ data: matches ? paidRecharge : null, error: null });
    }
    const data = table === 'ai_wallet_auto_topup_refund_reversals' ? null :
      table === 'ai_wallet_auto_topup_reservations' ? autoTopupReviews.find(row => row.id === this.id) :
      table === 'billing_paid_upgrade_intents' ? upgradeReviews.find(row => row.quote_id === this.id) :
      rows.find(row => row.id === this.id);
    return Promise.resolve({ data: data || null, error: null });
  },
  insert(payload) { this.payload = payload; return this; },
  update(payload) {
    assert.equal(table, 'billing_subscriptions');
    assert.equal(payload.last_checked_at, new Date(now).toISOString());
    return this;
  },
  single() {
    if (table === 'billing_paid_upgrade_quotes') {
      assert.deepEqual(this.filters, { id:reviewQuote,subscription_id:'own-fixture' });
      return Promise.resolve({ data:{ total_paise:1000,currency:'INR',period_end:new Date(now).toISOString() },error:null });
    }
    const action = { id: recordedActions.length + 1, ...this.payload, created_at: new Date(now).toISOString() };
    recordedActions.push(action);
    return Promise.resolve({ data: action, error: null });
  },
  limit(count) {
    if (table === 'billing_renewal_charge_review_events') {
      assert.equal(count,51);
      assert.deepEqual(this.filters,{ subscription_id:rows[0].id });
      return Promise.resolve({data:Array.from({length:51},(_,index)=>({
        id:'review-'+index,source:'renewal_after_cancellation',reason:'charge_after_cancellation',
        observed_provider_subscription_id:'sub_fixture',reported_invoice_id:'inv_fixture',
        reported_payment_id:'pay_fixture',recorded_at:new Date(now).toISOString()
      })),error:null});
    }
    if (table === 'ai_wallet_auto_topup_adjustments' || table === 'ai_wallet_auto_topup_dispute_observations') {
      assert.equal(count,51);
      assert.equal(this.id,autoTopupReviews[0].id);
      return Promise.resolve({data:table === 'ai_wallet_auto_topup_adjustments' ? [topupAdjustment] : [],error:null});
    }
    if (table === 'ai_wallet_auto_topup_reservations') {
      assert.equal(count,51);
      return Promise.resolve({data:autoTopupReviews,error:null});
    }
    if (table === 'billing_paid_upgrade_refunds' || table === 'billing_paid_upgrade_dispute_observations') {
      assert.equal(count, 51);
      const isRefund = table === 'billing_paid_upgrade_refunds';
      assert.deepEqual(this.filters, { [isRefund ? 'quote_id' : 'billing_paid_upgrade_disputes.quote_id']: reviewQuote });
      const data = isRefund ? [upgradeRefund] : [{ ...dispute,billing_paid_upgrade_disputes:{ quote_id:reviewQuote } }];
      return Promise.resolve({ data, error:null });
    }
    if (table==='billing_paid_upgrade_intents') {
      assert.equal(count,51);
      const data=this.includePausedCapture && showPausedCapture ? [...upgradeReviews,pausedCapture] : upgradeReviews;
      return Promise.resolve({data,error:null});
    }
    if (table==='ai_wallet_refund_events') {
      assert.equal(count,51);
      const refunds=this.id===rows[0].id?[{provider_refund_id:'rfnd_verified',provider_payment_id:'pay_verified',
        amount_paise:100,currency:'INR',recorded_at:new Date(now).toISOString()}]:[];
      return Promise.resolve({data:refunds,error:null});
    }
    return Promise.resolve({ data: table === 'billing_issue_actions' ? recordedActions : ['billing_subscription_payments','billing_subscription_attempt_archive','billing_mandate_replacements'].includes(table) ? [] : rows, error: null }); }
}; } } });
const originalNow = Date.now;
Date.now = () => now;
service.reconcile = async row => {
  reconciledRows.push(row.id);
  if (row.id === 'ambiguous-create') throw new Error('subscription_creation_requires_review');
};

(async () => {
  process.env.NODE_ENV = 'test';
  process.env.BILLING_TEST_ENABLED = 'true';
  process.env.AI_TRIAL_METERING_ENABLED = 'true';
  process.env.INTERNAL_CRON_SECRET = 'synthetic-test-secret';
  const app = express();
  app.use(express.json());
  app.use('/internal', requireInternalCronSecret, require('../routes/internal.routes'));
  app.use('/api/admin/billing', (req, res, next) => {
    req.auth = req.get('x-test-demo') === 'true'
      ? { userId: 'admin', sessionType: 'demo' }
      : { userId: req.get('x-test-user') || 'client', sessionType: 'clerk' };
    if (req.auth.userId === 'admin' && req.get('x-test-platform-admission') === 'true') {
      req.platformTeamRole = 'platform_owner';
    }
    next();
  }, require('../routes/adminBilling.routes'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/internal/billing-issues`;
  const adminUrl = `http://127.0.0.1:${server.address().port}/api/admin/billing/issues`;
  try {
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers: { Authorization: 'Bearer synthetic-test-secret' } });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.scanned, rows.filter(row => !row.cancelled_at || row.review_required || row.renewal_charge_review_required || row.subscription_refund_review_required).length);
    assert.equal(data.issues.length, 10);
    const renewalReview = data.issues.find(issue => issue.subscriptionId === 'charged-after-cancel');
    assert.equal(renewalReview.reason, 'manual_payment_review');
    assert.deepEqual(renewalReview.reviewHolds, ['renewal_charge']);
    assert.equal(data.issues.find(issue => issue.reason === 'mandate_completed_before_paid_access_end').severity, 'warning');
    assert.equal(data.issues.find(issue => issue.reason === 'renewal_mandate_halted').severity, 'warning');
    assert.equal(data.issues.find(issue => issue.reason === 'authorization_window_missed').severity, 'critical');
    assert.equal(data.issues.find(issue => issue.reason === 'authorization_deadline_approaching').authorizationDeadlineAt, '2026-11-18T13:00:00.000Z');
    assert.equal(data.issues.find(issue => issue.reason === 'paid_period_ended_without_verified_renewal').severity, 'critical');
    assert.equal(data.issues.find(issue => issue.reason === 'trial_ended_without_verified_paid_period').severity, 'critical');
    assert.equal(data.truncated, false);
    const schedulerSecret = 'a'.repeat(64);
    const schedulerHeaders = { Authorization: `Bearer ${schedulerSecret}` };
    const reconciliationUrl = new URL('/internal/reconcile-billing', url);
    const walletReconciliationUrl = new URL('/internal/reconcile-wallet', url);
    const schedulerPost = { method: 'POST', headers: schedulerHeaders };
    process.env.BILLING_TEST_INTERNAL_CRON_SECRET = schedulerSecret;
    for (const runtime of ['test', 'production']) {
      process.env.NODE_ENV = runtime;
      assert.equal((await fetch(url, { headers: schedulerHeaders })).status, 401);
      assert.equal((await fetch(reconciliationUrl, schedulerPost)).status, 401);
      assert.equal((await fetch(walletReconciliationUrl, schedulerPost)).status, 401);
    }
    process.env.NODE_ENV = 'staging';
    process.env.SUPABASE_URL = 'https://unrelated-fixture.supabase.co';
    assert.equal((await fetch(url, { headers: schedulerHeaders })).status, 401);
    assert.equal((await fetch(reconciliationUrl, schedulerPost)).status, 401);
    assert.equal((await fetch(walletReconciliationUrl, schedulerPost)).status, 401);
    process.env.SUPABASE_URL = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
    assert.equal((await fetch(reconciliationUrl, { method: 'POST' })).status, 401);
    assert.equal((await fetch(reconciliationUrl, {
      method: 'POST', headers: { Authorization: 'Bearer synthetic-test-secret' }
    })).status, 403);
    assert.deepEqual(reconciledRows, []);
    const subscriptionRun = await fetch(reconciliationUrl, schedulerPost);
    assert.equal(subscriptionRun.status, 200);
    assert.equal(subscriptionRun.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await subscriptionRun.json(), { checked: 1, pending: 1 });
    assert.deepEqual(reconciledRows, ['bound-mandate', 'ambiguous-create']);
    schedulerRows = [{ id: 'bound-mandate' }];
    assert.equal((await fetch(walletReconciliationUrl, { method: 'POST' })).status, 401);
    assert.equal((await fetch(walletReconciliationUrl, {
      method: 'POST', headers: { Authorization: 'Bearer synthetic-test-secret' }
    })).status, 403);
    const disabledWalletRun = await fetch(walletReconciliationUrl, schedulerPost);
    assert.equal(disabledWalletRun.status, 200);
    assert.equal(disabledWalletRun.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await disabledWalletRun.json(), { status: 'disabled' });
    const schedulerScan = await fetch(url, { headers: schedulerHeaders });
    assert.equal(schedulerScan.status, 200);
    assert.equal(schedulerScan.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await schedulerScan.json(), {
      scanned: data.scanned, truncated: data.truncated,
      issues: data.issues.map(({ severity }) => ({ severity }))
    });
    Object.assign(process.env,{BILLING_TEST_PAID_UPGRADE_ENABLED:'true',AI_WALLET_FOUNDATION_ENABLED:'true',
      SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co',SUPABASE_SERVICE_ROLE_KEY:'fixture',
      RAZORPAY_KEY_ID:'rzp_test_fixture',RAZORPAY_KEY_SECRET:'fixture'});
    const recoveryScan=await fetch(url,{headers:schedulerHeaders});
    assert.deepEqual(await recoveryScan.json(),{scanned:data.scanned,truncated:data.truncated,
      issues:[...data.issues.map(({severity})=>({severity})),{severity:'critical'}]});
    const protectedRecovery=await fetch(url,{headers:{Authorization:'Bearer synthetic-test-secret'}});
    assert.deepEqual((await protectedRecovery.json()).paidUpgradeRecovery,{reviews:upgradeReviews,truncated:false});
    process.env.BILLING_TEST_PAID_UPGRADE_ENABLED='false';
    showPausedCapture=true;
    const pausedResponse=await fetch(url,{headers:schedulerHeaders});
    assert.equal(pausedResponse.status,200);
    assert.deepEqual((await pausedResponse.json()).issues,[...data.issues.map(({severity})=>({severity})),
      {severity:'critical'},{severity:'critical'}]);
    const pausedReview=await fetch(url,{headers:{Authorization:'Bearer synthetic-test-secret'}});
    assert.deepEqual((await pausedReview.json()).paidUpgradeRecovery,{reviews:[...upgradeReviews,pausedCapture],truncated:false});
    showPausedCapture=false;
    process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED = 'true';
    process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND = 'qa-mandate-brand';
    const mandateScan = await fetch(url, { headers: schedulerHeaders });
    assert.deepEqual(await mandateScan.json(), {
      scanned: data.scanned, truncated: false, issues: [...data.issues.map(({severity}) => ({severity})),{severity:'warning'},{severity:'critical'}]
    });
    assert.equal((await fetch(adminUrl)).status,403);
    const adminMandateScan = await fetch(adminUrl,{headers:{'x-test-user':'admin'}});
    assert.equal(adminMandateScan.status,200);
    assert.equal(adminMandateScan.headers.get('cache-control'),'no-store');
    assert.deepEqual((await adminMandateScan.json()).walletMandateClosures,{
      reviews:[{brandId:'qa-mandate-brand',providerOrderId:'order_ExpiredCheckout',
        checkoutExpiredAt:unresolvedCheckout.checkout_expires_at,mandateExpiresAt:unresolvedCheckout.mandate_expires_at}],
      truncated:false
    });
    checkoutReviews = Array(51).fill(unresolvedCheckout);
    const bounded = await fetch(url,{headers:schedulerHeaders}).then(response=>response.json());
    assert.equal(bounded.truncated,true);
    assert.equal(bounded.issues.length,data.issues.length+51);
    checkoutReviews = [];
    const cleared = await fetch(url,{headers:schedulerHeaders}).then(response=>response.json());
    assert.deepEqual(cleared,{scanned:data.scanned,truncated:false,
      issues:[...data.issues.map(({severity})=>({severity})),{severity:'critical'}]});
    delete process.env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
    delete process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED;
    const schedulerRun = await fetch(reconciliationUrl, { method: 'POST', headers: schedulerHeaders });
    assert.equal(schedulerRun.status, 200);
    assert.deepEqual(await schedulerRun.json(), { checked: 1, pending: 0 });
    assert.equal(scheduler.enabled({ ...process.env, NODE_ENV: 'production' }), false);
    assert.equal(scheduler.enabled({ ...process.env, SUPABASE_URL: 'https://another-project.supabase.co' }), false);
    assert.equal(scheduler.enabled(process.env), true);
    let leased;
    const worker = scheduler.createWorker({
      port: server.address().port, secret: schedulerSecret,
      db: { async rpc(name, args) {
        if (name === 'claim_billing_test_scheduled_job') {
          assert.equal(leased, undefined);
          leased = args.p_lease;
          return { data: [{ request_id:'123', route:'/billing-issues' }] };
        }
        assert.equal(name, 'finish_billing_test_scheduled_job');
        assert.equal(args.p_lease, leased);
        assert.equal(args.p_request, '123');
        assert.deepEqual(args.p_result, { status:'completed', httpStatus:200, scanned:data.scanned, truncated:data.truncated,
          critical:data.issues.filter(issue=>issue.severity==='critical').length,
          warnings:data.issues.filter(issue=>issue.severity==='warning').length });
        assert.doesNotMatch(JSON.stringify(args.p_result), /subscriptionId|brandId/);
        return { data: true };
      } }, report() {}
    });
    await Promise.all([worker(),worker()]);
    let drainCalls = 0;
    const recoverySummary = { debits: { recovered: 1, pending: 0, errors: 0 },
      lateMandates: { recovered: 0, pending: 1, errors: 0 },
      verifiedMandates: { recovered: 2, pending: 1, errors: 0 } };
    app.locals.walletAutoTopupRecovery = {
      async drain() {
        drainCalls++;
        return { ...recoverySummary, providerDetails: 'must stay private' };
      }
    };
    process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED = 'true';
    process.env.RAZORPAY_KEY_ID = 'rzp_live_fixture';
    assert.deepEqual(await (await fetch(walletReconciliationUrl, schedulerPost)).json(), { status: 'disabled' });
    assert.equal(drainCalls, 0);
    process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
    const walletRun = await fetch(walletReconciliationUrl, schedulerPost);
    assert.equal(walletRun.status, 200);
    assert.deepEqual(await walletRun.json(), { status: 'completed', ...recoverySummary });
    assert.equal(drainCalls, 1);
    let mandateSummary;
    const drainMandates = scheduler.createWorker({ port: server.address().port, secret: schedulerSecret, report() {}, db: {
      async rpc(name, args) {
        if (name === 'claim_billing_test_scheduled_job') return { data: [{ request_id: '124', route: '/reconcile-wallet' }] };
        assert.equal(name, 'finish_billing_test_scheduled_job');
        mandateSummary = args.p_result;
        return { data: true };
      }
    } });
    await drainMandates();
    assert.deepEqual(mandateSummary, { status: 'completed', httpStatus: 200, recovered: 3, pending: 2, errors: 0 });
    app.locals.walletAutoTopupRecovery.drain = async () => { throw new Error('private wallet error'); };
    const failedWalletRun = await fetch(walletReconciliationUrl, schedulerPost);
    assert.equal(failedWalletRun.status, 503);
    assert.deepEqual(await failedWalletRun.json(), { message: 'Billing scheduler could not complete the request.' });
    delete process.env.WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED;
    const walletService = require('../services/walletRecharge.service');
    const originalManualRecovery = walletService.reconcileOpenRecharge;
    const usageService = require('../services/aiUsageReconciliation.service');
    const originalUsageRecovery = usageService.recoverFundedGroqReceipts;
    try {
      const manual = { recovered:1,pending:0,errors:0 };
      walletService.reconcileOpenRecharge = async () => manual;
      const response = await fetch(walletReconciliationUrl, schedulerPost);
      assert.equal(response.status,200);
      assert.deepEqual(await response.json(),{
        status:'completed',debits:null,lateMandates:null,verifiedMandates:null,manualRecharges:manual
      });
      const aiUsage = { recovered:2,pending:1,errors:0 };
      usageService.recoverFundedGroqReceipts = async () => aiUsage;
      const recoveryWithUsage = await fetch(walletReconciliationUrl,schedulerPost);
      assert.deepEqual(await recoveryWithUsage.json(),{
        status:'completed',debits:null,lateMandates:null,verifiedMandates:null,manualRecharges:manual,aiUsage
      });
      let completed=false;
      const drainManual=scheduler.createWorker({ port:server.address().port,secret:schedulerSecret,report() {}, db:{
        async rpc(name,args){
          if(name==='claim_billing_test_scheduled_job')return {data:[{request_id:'456',route:'/reconcile-wallet'}]};
          assert.equal(name,'finish_billing_test_scheduled_job');
          assert.deepEqual(args.p_result,{status:'completed',httpStatus:200,recovered:3,pending:1,errors:0});
          completed=true;
          return {data:true};
        }
      } });
      await drainManual();
      assert.equal(completed,true);
    } finally {
      walletService.reconcileOpenRecharge=originalManualRecovery;
      usageService.recoverFundedGroqReceipts=originalUsageRecovery;
    }
    const workingDependencies = service.dependencies;
    service.dependencies = () => { throw new Error('private provider error details'); };
    try {
      for (const [endpoint, method] of [[url, 'GET'], [reconciliationUrl, 'POST']]) {
        const failed = await fetch(endpoint, { method, headers: schedulerHeaders });
        assert.equal(failed.status, 503);
        assert.equal(failed.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await failed.json(), { message: 'Billing scheduler could not complete the request.' });
      }
    } finally {
      service.dependencies = workingDependencies;
    }
    for (const [path, method] of [
      ['/internal/run-delay-check', 'POST'],
      ['/internal/refresh-instagram-tokens', 'POST'],
      ['/internal/ai-usage-issues', 'GET'],
      ['/internal/billing-issues', 'POST'],
      ['/internal/reconcile-wallet', 'GET'],
      ['/internal/reconcile-billing', 'GET']
    ]) {
      assert.equal((await fetch(new URL(path, url), { method, headers: schedulerHeaders })).status, 401);
    }
    const originalFunded = process.env.AI_FUNDED_USAGE_ENABLED;
    const originalWalletFoundation = process.env.AI_WALLET_FOUNDATION_ENABLED;
    process.env.AI_FUNDED_USAGE_ENABLED = 'true';
    process.env.AI_WALLET_FOUNDATION_ENABLED = 'true';
    try {
      const invalidCursor = await fetch(new URL('/internal/ai-usage-issues?after=bad', url), {
        headers: { Authorization: 'Bearer synthetic-test-secret' }
      });
      assert.equal(invalidCursor.status, 400);
      assert.equal(invalidCursor.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await invalidCursor.json(), { message: 'Invalid reconciliation cursor.' });
    } finally {
      if (originalFunded === undefined) delete process.env.AI_FUNDED_USAGE_ENABLED;
      else process.env.AI_FUNDED_USAGE_ENABLED = originalFunded;
      if (originalWalletFoundation === undefined) delete process.env.AI_WALLET_FOUNDATION_ENABLED;
      else process.env.AI_WALLET_FOUNDATION_ENABLED = originalWalletFoundation;
    }
    process.env.AI_TRIAL_METERING_ENABLED = 'false';
    assert.equal((await fetch(url, { headers: schedulerHeaders })).status, 401);
    process.env.AI_TRIAL_METERING_ENABLED = 'true';
    assert.equal((await fetch(adminUrl)).status, 403);
    assert.equal((await fetch(adminUrl, { headers: { 'x-test-user': 'admin', 'x-test-demo': 'true' } })).status, 403);
    const adminResponse = await fetch(adminUrl, { headers: { 'x-test-user': 'admin' } });
    assert.equal(adminResponse.status, 200);
    assert.deepEqual(await adminResponse.json(), data);
    const upgradePath = new URL('/api/admin/billing/upgrade-reviews', adminUrl);
    const upgradeEvidencePath = new URL(`${upgradePath.pathname}/${reviewQuote}`, adminUrl);
    const adminHeaders = { 'x-test-user': 'admin' };
    assert.equal((await fetch(upgradePath)).status, 403);
    assert.equal((await fetch(upgradeEvidencePath, { headers:{ ...adminHeaders,'x-test-demo':'true' } })).status, 403);
    const adminUpgrades = await fetch(upgradePath, { headers:adminHeaders });
    assert.equal(adminUpgrades.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await adminUpgrades.json(), { reviews:upgradeReviews,truncated:false });
    const upgradeEvidence = await fetch(upgradeEvidencePath, { headers:adminHeaders });
    assert.equal(upgradeEvidence.headers.get('cache-control'), 'no-store');
    const snapshot = await upgradeEvidence.json();
    assert.deepEqual(snapshot.refunds, [upgradeRefund]);
    assert.deepEqual(snapshot.disputeObservations, [dispute]);
    assert.equal(snapshot.truncated, false);
    assert.equal((await fetch(new URL(`${upgradePath.pathname}/malformed`, adminUrl), { headers:adminHeaders })).status, 400);
    assert.equal((await fetch(new URL(`${upgradePath.pathname}/12345678-abcd-abcd-abcd-123456789000`, adminUrl),
      { headers:adminHeaders })).status, 404);
    const autoTopupPath = new URL('/api/admin/billing/wallet-auto-topup-reviews', adminUrl);
    assert.equal((await fetch(autoTopupPath)).status,403);
    assert.equal((await fetch(autoTopupPath,{headers:{...adminHeaders,'x-test-demo':'true'}})).status,403);
    assert.equal((await fetch(autoTopupPath,{headers:adminHeaders})).status,503);
    const oldEnv = process.env;
    process.env = { ...oldEnv, NODE_ENV:'staging', WALLET_AUTO_TOPUP_RECONCILIATION_TEST_ENABLED:'true',
      SUPABASE_URL:'https://eqhuiejxacgjmgrbubgw.supabase.co', SUPABASE_SERVICE_ROLE_KEY:'fixture',
      RAZORPAY_KEY_ID:'rzp_test_fixture', RAZORPAY_KEY_SECRET:'fixture' };
    try {
      const alertsPath = new URL('/api/admin/billing/wallet-alert-delivery?brand=another-workspace', adminUrl);
      assert.equal((await fetch(alertsPath,{headers:adminHeaders})).status,404);
      process.env.BILLING_ALERT_EMAIL_STAGING_BRAND_ID = 'email-fixture';
      process.env.CLERK_SECRET_KEY = 'sk_test_fixture';
      assert.equal((await fetch(alertsPath)).status,403);
      assert.equal((await fetch(alertsPath,{headers:{...adminHeaders,'x-test-demo':'true'}})).status,403);
      const alerts = await fetch(alertsPath,{headers:adminHeaders});
      assert.equal(alerts.status,200);
      assert.equal(alerts.headers.get('cache-control'),'no-store');
      assert.deepEqual(await alerts.json(),{alerts:[{status:'accepted',delivery_status:'bounced'}],truncated:false});

      const lookup = reference => new URL(`/api/admin/billing/wallet-recharge-issues/lookup?reference=${encodeURIComponent(reference)}`, adminUrl);
      assert.equal((await fetch(lookup('pay_WalletPaid'),{headers:adminHeaders})).status,404);
      process.env.WALLET_RECHARGE_TEST_ENABLED = 'true';
      process.env.WALLET_RECHARGE_TEST_BRAND = 'wallet-qa';
      assert.equal((await fetch(lookup('pay_WalletPaid'))).status,403);
      assert.equal((await fetch(lookup('PAY_WalletPaid'),{headers:adminHeaders})).status,400);
      assert.equal((await fetch(lookup('pay_DifferentWorkspace'),{headers:adminHeaders})).status,404);
      for (const reference of [paidRecharge.id,paidRecharge.provider_payment_id]) {
        const response = await fetch(lookup(reference),{headers:adminHeaders});
        assert.equal(response.status,200);
        assert.equal(response.headers.get('cache-control'),'no-store');
        const { recharge } = await response.json();
        assert.equal(recharge.rechargeId,paidRecharge.id);
        assert.equal(recharge.reviewRequired,false);
        assert.equal(recharge.totalPaise,'11800');
      }

      const reviewResponse = await fetch(autoTopupPath,{headers:adminHeaders});
      assert.equal(reviewResponse.status,200);
      assert.equal(reviewResponse.headers.get('cache-control'),'no-store');
      assert.deepEqual(await reviewResponse.json(),{reviews:autoTopupReviews,truncated:false});
      const detailPath = new URL(`${autoTopupPath.pathname}/${autoTopupReviews[0].id}`,adminUrl);
      assert.equal((await fetch(detailPath)).status,403);
      const originalDependencies = service.dependencies;
      let currentRole = 'platform_owner';
      let nextRole = currentRole;
      let checks = 0;
      service.dependencies = () => {
        const deps = originalDependencies();
        return { ...deps, db: {
          from(table) {
            currentRole = nextRole;
            return deps.db.from(table);
          },
          rpc(name, args) {
            if (name === 'platform_team_role') {
              checks++;
              assert.deepEqual(args, { p_user_id: 'admin' });
              return currentRole === null ? { error: { code: 'database_unavailable' } } : { data: currentRole };
            }
            currentRole = nextRole;
            return deps.db.rpc(name, args);
          }
        } };
      };
      try {
        const platformHeaders = { ...adminHeaders, 'x-test-platform-admission': 'true' };
        const endpoints = [adminUrl, alertsPath, upgradePath, upgradeEvidencePath,
          new URL('/api/admin/billing/wallet-recharge-issues', adminUrl),
          lookup('pay_WalletPaid'), lookup('pay_DifferentWorkspace'), autoTopupPath, detailPath,
          new URL(`/api/admin/billing/wallet-recharge-issues/${rows[0].id}/refunds`, adminUrl),
          `${adminUrl}/${rows[0].id}/actions`];
        for (const endpoint of endpoints) {
          currentRole = 'platform_owner';
          nextRole = 'cofounder_admin';
          const denied = await fetch(endpoint, { headers: platformHeaders });
          assert.equal(denied.status, 403, String(endpoint));
          assert.equal(denied.headers.get('cache-control'), 'private, no-store');
          assert.deepEqual(await denied.json(), { error: 'platform_owner_required' });
        }
        nextRole = null;
        const unavailable = await fetch(upgradePath, { headers: platformHeaders });
        assert.equal(unavailable.status, 503);
        assert.deepEqual(await unavailable.json(), { error: 'platform_access_unavailable' });
        nextRole = 'platform_owner';
        const allowed = await fetch(upgradePath, { headers: platformHeaders });
        assert.equal(allowed.status, 200);
        assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await allowed.json(), { reviews: upgradeReviews, truncated: false });
        assert.equal(checks, endpoints.length + 2);
      } finally {
        service.dependencies = originalDependencies;
      }
      const detail = await fetch(detailPath,{headers:adminHeaders});
      assert.equal(detail.status,200);
      assert.equal(detail.headers.get('cache-control'),'no-store');
      assert.deepEqual(await detail.json(),{
        reservation:autoTopupReviews[0],reversal:null,adjustments:[topupAdjustment],disputes:[],truncated:false
      });
      const reversePath = new URL(`${detailPath.pathname}/reverse-full-refund`,adminUrl);
      assert.equal((await fetch(reversePath,{method:'POST'})).status,403);
      assert.equal((await fetch(reversePath,{method:'POST',headers:{...adminHeaders,'x-test-demo':'true'}})).status,403);
      const baseDependencies = service.dependencies;
      const fixture = autoTopupReviews[0];
      let fullPaymentRefund = false, reversalWrites = 0, availableCredit = false, evidenceRecorded = true, refundReads = 0;
      let authorityRevokedAt, platformOwnerActive = true;
      let refunds = [
        {id:'rfnd_SplitOne',payment_id:fixture.provider_payment_id,status:'processed',currency:'INR',amount:25000},
        {id:'rfnd_SplitTwo',payment_id:fixture.provider_payment_id,status:'processed',currency:'INR',amount:34000}
      ];
      const fullRefundGateway = {
        async payment(id) {
          assert.equal(id,fixture.provider_payment_id);
          return { id,order_id:fixture.provider_order_id,amount:59000,currency:'INR',created_at:now/1000,
            status:fullPaymentRefund?'refunded':'captured',refund_status:fullPaymentRefund?'full':'partial',
            amount_refunded:fullPaymentRefund?59000:100 };
        },
        async refundsForPayment(id) {
          assert.equal(id,fixture.provider_payment_id);
          refundReads++;
          if (authorityRevokedAt==='refunds') platformOwnerActive = false;
          return refunds;
        },
        async order(id) {
          assert.equal(id,fixture.provider_order_id);
          if (authorityRevokedAt==='order') platformOwnerActive = false;
          return { id,receipt:'wa_'+fixture.id.replaceAll('-',''),status:'paid',amount:59000,amount_paid:59000,
            amount_due:0,currency:'INR' };
        }
      };
      service.dependencies = () => {
        const { db } = baseDependencies();
        return { gateway:fullRefundGateway,db:{ ...db, async rpc(name,args) {
          const {p_refund_ids,p_refund_paise,...scope}=args;
          assert.deepEqual(scope,{p_id:fixture.id,p_brand:fixture.brand_id,p_order:'order_Topup',
            p_payment:'pay_Topup',p_currency:'INR',p_gross_refunded_paise:59000,p_operator:'admin'});
          if (name.endsWith('_as_platform_owner') && !platformOwnerActive) {
            const expected = authorityRevokedAt==='order'
              ? 'reverse_wallet_auto_topup_refund_as_platform_owner'
              : 'recover_posted_wallet_auto_topup_refund_as_platform_owner';
            assert.equal(name,expected);
            return {data:'platform_owner_required'};
          }
          if (name==='recover_and_reverse_posted_wallet_auto_topup_refund') {
            assert.deepEqual(p_refund_ids,['rfnd_SplitOne','rfnd_SplitTwo']);
            assert.deepEqual(p_refund_paise,[25000,34000]);
            evidenceRecorded = true;
          } else {
            assert.equal(name,'reverse_verified_full_wallet_auto_topup_refund');
            if (!evidenceRecorded) return {data:'incomplete_processed_refunds'};
          }
          if (!availableCredit) return {data:'insufficient_available_credit'};
          return {data:reversalWrites++===0?'reversed':'already_reversed'};
        } } };
      };
      const execute = () => fetch(reversePath,{method:'POST',headers:adminHeaders});
      try {
        const partial = await execute();
        assert.equal(partial.status,409);
        assert.deepEqual(await partial.json(),{error:'provider_refund_not_full'});
        assert.equal(refundReads,0);
        fullPaymentRefund = true;
        evidenceRecorded = false;
        const split = refunds.pop();
        const incomplete = await execute();
        assert.equal(incomplete.status,409);
        assert.deepEqual(await incomplete.json(),{error:'incomplete_processed_refunds'});
        refunds.push(split);
        delete fixture.financial_review_at;
        const insufficient = await execute();
        assert.equal(insufficient.status,409);
        assert.deepEqual(await insufficient.json(),{error:'insufficient_available_credit'});
        assert.equal(evidenceRecorded,true);
        assert.equal(reversalWrites,0);
        fixture.financial_review_at = new Date(now).toISOString();
        availableCredit = true;
        const applied = await execute();
        assert.equal(applied.status,200);
        assert.deepEqual(await applied.json(),{status:'reversed'});
        assert.deepEqual(await (await execute()).json(),{status:'already_reversed'});
        assert.equal(refundReads,2);
        const scopedReverse = () => require('../services/walletAutoTopupFinancialReview.service').reverseFullRefund({
          reservationId:fixture.id,operatorUserId:'admin',requirePlatformOwner:true
        }, service.dependencies());
        const priorReversals = reversalWrites;
        authorityRevokedAt = 'order';
        assert.equal(await scopedReverse(),'platform_owner_required');
        assert.equal(refundReads,2,'A denied direct reversal must not attempt another provider read.');
        delete fixture.financial_review_at;
        platformOwnerActive = true;
        evidenceRecorded = false;
        authorityRevokedAt = 'refunds';
        assert.equal(await scopedReverse(),'platform_owner_required');
        assert.equal(evidenceRecorded,false,'A revoked operator cannot add provider evidence.');
        assert.equal(reversalWrites,priorReversals,'Revocation must leave wallet credit unchanged.');
      } finally {
        service.dependencies = baseDependencies;
      }
    } finally {
      process.env = oldEnv;
    }
    const refundsPath=new URL(`/api/admin/billing/wallet-recharge-issues/${rows[0].id}/refunds`,adminUrl);
    assert.equal((await fetch(refundsPath)).status,403);
    const adminRefunds=await fetch(refundsPath,{headers:{'x-test-user':'admin'}});
    assert.equal(adminRefunds.status,200);
    assert.equal(adminRefunds.headers.get('cache-control'),'no-store');
    assert.deepEqual(await adminRefunds.json(),{refunds:[{refundId:'rfnd_verified',paymentId:'pay_verified',
      amountPaise:'100',currency:'INR',recordedAt:new Date(now).toISOString()}],truncated:false});
    const actionUrl = `${adminUrl}/${rows[0].id}/actions`;
    assert.equal((await fetch(actionUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'acknowledged' }) })).status, 403);
    assert.equal((await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'resolved' }) })).status, 400);
    const mismatchedAction = await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'trial_ended_without_verified_paid_period', action: 'acknowledged' }) });
    assert.equal(mismatchedAction.status, 409, JSON.stringify(await mismatchedAction.json()));
    const logged = await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'acknowledged' }) });
    assert.equal(logged.status, 201);
    assert.equal(logged.headers.get('cache-control'), 'no-store');
    assert.equal((await logged.json()).action.operator_user_id, 'admin');
    providerRecord = { ...providerRecord, plan_id: 'wrong_plan' };
    const badCheck = await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'provider_checked' }) });
    assert.equal(badCheck.status, 409);
    assert.equal(recordedActions.length, 1);
    providerRecord = { ...providerRecord, plan_id: 'plan_fixture' };
    providerHistory = {items:[],complete:false};
    const incompleteCheck = await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'provider_checked' }) });
    assert.equal(incompleteCheck.status,409);
    assert.equal(recordedActions.length,1,'failed financial inspection must not create a successful audit entry');
    providerHistory = {items:[{id:'inv_one',subscription_id:'sub_fixture',status:'paid',payment_id:'pay_one',order_id:'order_one',amount:99900,currency:'INR'}],complete:true};
    providerPayment = {id:'pay_one',order_id:'order_one',amount:99900,currency:'INR',status:'refunded',amount_refunded:99900,email:'private@example.test'};
    const checked = await fetch(actionUrl, { method: 'POST', headers: { 'x-test-user': 'admin', 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'manual_payment_review', action: 'provider_checked' }) });
    assert.equal(checked.status, 201);
    const evidence=(await checked.json()).action.provider_evidence;
    assert.equal(evidence.status,'active');
    assert.equal(evidence.financial.mandates[0].paidInvoices[0].refundedPaise,99900);
    assert.equal(evidence.financial.mandates[0].paidInvoices[0].ledgerStatus,'not_recorded');
    assert.equal(evidence.financial.resolutionVerified,false);
    assert.equal(JSON.stringify(evidence).includes('private@example.test'),false);
    assert.equal(rows[0].review_required,true,'inspection must not clear the unresolved issue');
    const legacyDependencies = service.dependencies;
    let currentPlatformRole = 'platform_owner';
    try {
      service.dependencies = () => {
        const { db, gateway } = legacyDependencies();
        return {
          db: { ...db, async rpc(name, args) {
            if (name === 'list_paid_upgrade_mandates') return db.rpc(name, args);
            assert.equal(name, 'record_billing_issue_action_as_platform_owner');
            assert.equal(args.p_operator, 'platform-operator');
            assert.equal(args.p_provider_evidence.status, 'active');
            if (currentPlatformRole !== 'platform_owner') {
              return { error: { code: '42501', message: 'platform_owner_required' } };
            }
            return { data: { operator_user_id: args.p_operator, action: args.p_action } };
          } },
          gateway: { ...gateway, async get() {
            currentPlatformRole = 'cofounder_admin';
            return providerRecord;
          } }
        };
      };
      await assert.rejects(recordBillingIssueAction(service, {
        subscriptionId: rows[0].id, reason: 'manual_payment_review', action: 'provider_checked',
        operatorUserId: 'platform-operator', requirePlatformOwner: true
      }), error => error.statusCode === 403);
      assert.equal(recordedActions.length,2,'A revoked Platform Owner must leave the audit history unchanged.');
    } finally {
      service.dependencies = legacyDependencies;
    }
    const history = await fetch(actionUrl, { headers: { 'x-test-user': 'admin' } });
    assert.equal(history.status, 200);
    assert.equal(history.headers.get('cache-control'), 'no-store');
    const historyBody = await history.json();
    assert.equal(historyBody.actions.length, 2);
    assert.equal(historyBody.renewalChargeReviews.length, 50);
    assert.equal(historyBody.renewalChargeReviews[0].reported_invoice_id, 'inv_fixture');
    assert.equal(historyBody.renewalChargeReviewsTruncated, true);
    assert.equal((await fetch(actionUrl)).status, 403);
    process.env.BILLING_TEST_ENABLED = 'false';
    assert.equal((await fetch(url, { headers: schedulerHeaders })).status, 401);
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer synthetic-test-secret' } })).status, 503);
    assert.equal((await fetch(adminUrl, { headers: { 'x-test-user': 'admin' } })).status, 503);
    console.log('PASS billing issue classification, admin action audit and access gates');
  } finally {
    Date.now = originalNow;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
