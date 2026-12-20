const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { join } = require('node:path');
const { parse } = require('dotenv');
const { stagingConnection } = require('./test-staging-team-sql');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { CONSENT, FULL_TRIAL_MS, AUTHORIZATION_WINDOW_MS, isRecurringPaidInvoice, verifyInvoice } =
  require('../services/subscriptionBilling.service');
const { plans } = require('../services/billingCatalog.service');

const workspace = 'teviq-proration-qa-284cc7aff4e3';
const render = 'https://teviq-support-ai-staging.onrender.com';

function readFixture(config, provider) {
  const result = spawnSync('psql', ['-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1', '-v', 'provider=' + provider], {
    env: stagingConnection(config), encoding: 'utf8', timeout: 20000,
    input: `begin read only;
    set local statement_timeout = '10s';
    select json_build_object('subscription',s,
      'payments',(select coalesce(json_agg(p),'[]') from public.billing_subscription_payments p where p.subscription_id=s.id),
      'cycles',(select coalesce(json_agg(c),'[]') from public.ai_usage_cycles c where c.subscription_id=s.id),
      'charges',(select coalesce(json_agg(json_build_object('invoice', w.provider_invoice_id,
        'payment',w.provider_payment_id,'reconciledAt',w.reconciled_at)),'[]')
        from public.billing_subscription_webhook_receipts w
        where w.provider_subscription_id=s.provider_subscription_id and w.event_type='subscription.charged'
          and w.provider_payment_id is not null))
    from public.billing_subscriptions s
    join public.brands b on b.id=s.brand_id and b.is_active
    join public.client_workspace_owners o on o.brand_id=b.id and o.owner_user_id=s.owner_user_id
    where s.brand_id='${workspace}' and s.provider_subscription_id=:'provider';
    rollback;`
  });
  assert.equal(result.status, 0, 'Could not read the isolated first trial charge fixture.');
  assert.ok(result.stdout.trim(), 'The mandate is not the current subscription for the dedicated trial QA workspace.');
  return JSON.parse(result.stdout);
}

async function main() {
  const [mode, provider, ...rest] = process.argv.slice(2);
  assert.ok(!rest.length && ['--expired', '--authorized', '--captured'].includes(mode) &&
    typeof provider === 'string' && /^sub_[A-Za-z0-9]{1,124}$/.test(provider),
  'Use --expired, --authorized or --captured followed by the exact QA mandate ID.');
  const config = parse(readFileSync(join(__dirname, '../.env.staging')));
  assert.match(config.RAZORPAY_KEY_ID, /^rzp_test_[A-Za-z0-9]+$/);
  const { subscription, payments, cycles, charges } = readFixture(config, provider);
  const plan = plans.find(candidate => candidate.id === subscription.plan_version);
  const start = Date.parse(subscription.trial_started_at);
  const boundary = Date.parse(subscription.trial_ends_at);
  assert.ok(plan && subscription.consent_version === CONSENT && !subscription.direct_paid_conversion_at &&
    subscription.amount_paise === plan.amount_paise && subscription.currency === plan.currency &&
    boundary - start === FULL_TRIAL_MS + AUTHORIZATION_WINDOW_MS && !subscription.review_required &&
    !subscription.renewal_charge_review_required && !subscription.subscription_refund_review_required,
  'Expected the consented trial and exact plan terms without a financial review hold.');

  const gateway = createSubscriptionGateway({
    keyId: config.RAZORPAY_KEY_ID, keySecret: config.RAZORPAY_KEY_SECRET,
    fetchImpl(url, options) {
      assert.ok(options.method === 'GET' && new URL(url).origin === 'https://api.razorpay.com',
        'Acceptance permits only Razorpay Test Mode reads.');
      return fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12000) });
    }
  });
  const [response, mandate, invoices] = await Promise.all([
    fetch(render + '/health', { redirect: 'error', signal: AbortSignal.timeout(12000) }),
    gateway.get(provider),
    gateway.invoices(provider)
  ]);
  assert.ok(response.ok, 'Render staging health returned HTTP ' + response.status);
  const health = await response.json();
  assert.ok(health.ok && health.environment === 'staging' && /^[a-f0-9]{40}$/.test(health.revision));
  assert.ok(mandate.id === provider && mandate.plan_id === subscription.provider_plan_id && mandate.quantity === 1 &&
    mandate.start_at * 1000 === boundary && invoices.complete === true,
  'Provider mandate and invoice history must match the dedicated trial and its 78-hour boundary.');
  const recurring = invoices.items.filter(invoice => isRecurringPaidInvoice(invoice, plan.amount_paise));

  if (mode === '--expired') {
    assert.ok(mandate.status === 'expired' && mandate.paid_count === 0 &&
      subscription.provider_status === 'expired' && subscription.retry_required &&
      !subscription.access_started_at && !subscription.paid_until && !cycles.length && !payments.length && !recurring.length,
    'Expected expiry without trial activation, a paid cycle or a recorded charge.');
  } else {
    const authorizedAt = Date.parse(subscription.access_started_at);
    const trials = cycles.filter(cycle => cycle.cycle_kind === 'trial');
    assert.ok(authorizedAt >= start && authorizedAt <= start + AUTHORIZATION_WINDOW_MS &&
      trials.length === 1 && Date.parse(trials[0].period_start) === authorizedAt &&
      Date.parse(trials[0].period_end) === authorizedAt + FULL_TRIAL_MS &&
      Number(trials[0].included_allowance) === plan.included_tokens_per_paid_cycle / 10,
    'Expected on-time authorization and one original 72-hour trial cycle with the approved allowance.');
    if (mode === '--authorized') {
      assert.ok(mandate.status === 'authenticated' && mandate.paid_count === 0 &&
        subscription.provider_status === 'authenticated' &&
        !subscription.cancel_requested_at && !subscription.cancelled_at && !subscription.paid_until &&
        !payments.length && !recurring.length && cycles.length === 1 && Date.now() < boundary,
      'Expected a confirmed trial before the first scheduled debit.');
    } else {
      const first = recurring.filter(invoice => invoice.billing_start * 1000 === boundary);
      assert.equal(first.length, 1, 'Expected one provider invoice at the original first-charge boundary.');
      const [invoice] = first;
      const payment = await gateway.payment(invoice.payment_id);
      const verified = verifyInvoice(subscription, invoice, payment);
      const ledger = payments.find(row => row.invoice_id === verified.p_invoice && row.payment_id === verified.p_payment);
      const paidAt = invoice.paid_at * 1000;
      assert.ok(mandate.paid_count >= 1 && ledger && ledger.provider_subscription_id === provider && ledger.amount_paise === verified.p_amount &&
        ledger.currency === verified.p_currency && Date.parse(ledger.period_start) === Date.parse(verified.p_start) &&
        Date.parse(ledger.period_end) === Date.parse(verified.p_end) && invoice.amount_paid === verified.p_amount &&
        payment.invoice_id === invoice.id && Number.isSafeInteger(invoice.paid_at) && paidAt >= boundary &&
        paidAt <= Date.now() && paidAt < Date.parse(verified.p_end) && Date.parse(ledger.provider_paid_at) === paidAt &&
        Date.parse(subscription.paid_until) >= Date.parse(verified.p_end),
      'Provider capture and the first posted payment must match the original billing period.');
      const paidCycles = cycles.filter(cycle => cycle.cycle_kind === 'paid' && cycle.source_payment_id === ledger.payment_id);
      assert.ok(paidCycles.length === 1 && Date.parse(paidCycles[0].period_start) === boundary &&
        Date.parse(paidCycles[0].period_end) === Date.parse(verified.p_end) &&
        Number(paidCycles[0].included_allowance) === plan.included_tokens_per_paid_cycle,
      'Expected one matching funded usage cycle and the paid allowance.');
      assert.ok(charges.some(receipt => receipt.invoice === invoice.id && receipt.payment === payment.id &&
        Date.parse(receipt.reconciledAt) >= paidAt), 'Missing the signed charge receipt for the exact first payment and invoice.');
    }
  }
  console.log(JSON.stringify({
    mode: mode.slice(2), renderRevision: health.revision, firstChargeAt: new Date(boundary).toISOString(),
    postedPayments: payments.length, usageCycles: cycles.length,
    scheduledRunEvidence: mode === '--captured' ? 'Provider run origin requires independent evidence' : 'Pending'
  }));
}

main().catch(error => {
  console.error('Staging first trial charge verification failed: ' + error.message.split('\n')[0]);
  process.exitCode = 1;
});
