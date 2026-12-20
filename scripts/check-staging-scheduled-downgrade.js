const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('dotenv');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { isRecurringPaidInvoice } = require('../services/subscriptionBilling.service');
const { matchesScheduledReplacement } = require('../services/renewalMandate.service');

const ref = 'eqhuiejxacgjmgrbubgw';
const workspace = 'qa-provider-downgrade-source-4a9c3d6e-3a36-4e07-b901-30903e43b765';
const render = 'https://teviq-support-ai-staging.onrender.com';
const preview = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app';
const predecessor = 'sub_UE7QBf8ylrXZ5s';
const predecessorPayment = 'pay_UE7R0KKSWiDW2U';
const predecessorInvoice = 'inv_UE7QCH6NJQUx0K';
const boundary = Date.parse('2027-01-19T18:30:00Z');
const cutoff = boundary - 72 * 60 * 60 * 1000;
const standard = { plan: 'standard-test-v1', amount: 249900, tokens: 3000000, seats: 5 };
const starter = { plan: 'starter-test-v1', amount: 99900, tokens: 1000000, seats: 3 };
const env = parse(readFileSync(join(__dirname, '../.env.staging')));

function readFixture() {
  assert.equal(env.SUPABASE_URL, 'https://' + ref + '.supabase.co', 'Expected the isolated staging project.');
  assert.ok(isBillingTestDatabaseConfigured(env), 'Expected an isolated billing database.');
  const db = new URL(env.DATABASE_URL);
  const user = decodeURIComponent(db.username);
  assert.ok(
    ['postgres:', 'postgresql:'].includes(db.protocol) &&
    (db.hostname === 'db.' + ref + '.supabase.co' ||
      (db.hostname.endsWith('.pooler.supabase.com') && user.endsWith('.' + ref))),
    'Expected the database connection for the isolated staging project.'
  );

  // Read a single database snapshot. The fixed workspace is the existing provider-backed QA fixture.
  const input = `begin read only;
    set local statement_timeout = '10s';
    select jsonb_build_object(
      'id', s.id, 'owner', o.owner_user_id, 'payer', s.owner_user_id,
      'plan', s.plan_version, 'status', s.provider_status, 'provider', s.provider_subscription_id,
      'paidThrough', s.paid_until, 'amount', s.amount_paise, 'currency', s.currency,
      'claimedSeats', public.workspace_team_seats_claimed(b.id, o.owner_user_id, statement_timestamp()),
      'review', s.review_required or s.renewal_charge_review_required or s.subscription_refund_review_required,
      'payments', (select coalesce(jsonb_agg(p order by p.period_start), '[]')
        from public.billing_subscription_payments p where p.subscription_id=s.id),
      'paidCycles', (select coalesce(jsonb_agg(c order by c.period_start), '[]')
        from public.ai_usage_cycles c where c.brand_id=b.id and c.subscription_id=s.id and c.cycle_kind='paid'),
      'replacements', (select coalesce(jsonb_agg(r), '[]')
        from public.billing_mandate_replacements r where r.subscription_id=s.id
          and r.closed_at is null and (r.activated_at is null or r.downgrade_plan is not null)),
      'standardConsent', (select consenting_user_id from public.billing_mandate_replacements r
        where r.subscription_id=s.id and r.provider_subscription_id='${predecessor}' and r.activated_at is not null),
      'notices', (select coalesce(jsonb_agg(n), '[]')
        from public.workspace_team_downgrade_notices n where n.brand_id=b.id),
      'events', (select coalesce(jsonb_agg(jsonb_build_object('provider', w.provider_subscription_id, 'event', w.event_type,
        'payment', w.provider_payment_id, 'invoice', w.provider_invoice_id)), '[]')
        from public.billing_subscription_webhook_receipts w where w.provider_subscription_id in (
          select r.provider_subscription_id from public.billing_mandate_replacements r where r.subscription_id=s.id))
    )
    from public.billing_subscriptions s
    join public.brands b on b.id=s.brand_id and b.is_active
    join public.client_workspace_owners o on o.brand_id=b.id
    where b.id='${workspace}';
    rollback;`;
  const result = spawnSync('psql', ['-X', '-w', '-Atq', '-v', 'ON_ERROR_STOP=1'], {
    input, encoding: 'utf8', timeout: 18000,
    env: {
      PATH: process.env.PATH, PGHOST: db.hostname, PGPORT: db.port || '5432', PGUSER: user,
      PGPASSWORD: decodeURIComponent(db.password), PGDATABASE: db.pathname.slice(1),
      PGSSLMODE: 'require', PGCONNECT_TIMEOUT: '8'
    }
  });
  assert.equal(result.status, 0, 'Could not read the dedicated staging fixture.');
  const rows = result.stdout.trim().split('\n').filter(Boolean);
  assert.equal(rows.length, 1, 'Expected exactly one active workspace with a current owner and subscription.');
  return JSON.parse(rows[0]);
}

function request(url, options) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(12000), redirect: 'error' });
}

async function jsonRequest(url, label, options) {
  const response = await request(url, options);
  assert.ok(response.ok, label + ' returned HTTP ' + response.status + '.');
  if (options?.headers?.origin === preview) {
    assert.ok(response.headers.get('cache-control')?.includes('no-store') || label === 'Team roster',
      label + ' must not be cached.');
  }
  return response.json();
}

function clerk(path, body) {
  return jsonRequest('https://api.clerk.com/v1/' + path, 'Clerk Development ' + path.split('/')[0], {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: 'Bearer ' + env.CLERK_SECRET_KEY, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

async function readHostedOwner(owner) {
  assert.match(env.CLERK_SECRET_KEY, /^sk_test_[A-Za-z0-9]+$/, 'Expected Clerk Development credentials.');
  assert.match(owner, /^user_[a-zA-Z0-9]+$/, 'Expected the current QA Clerk subject.');
  const instance = await clerk('instance');
  assert.equal(instance.id, 'ins_3FpCZAHvYPBc3Gjm4EY0qltvale', 'Expected the isolated Clerk instance.');
  assert.equal(instance.environment_type, 'development', 'Expected Clerk Development.');
  const session = await clerk('sessions', { user_id: owner });
  assert.match(session.id, /^sess_[a-zA-Z0-9]+$/, 'Expected a temporary Clerk session.');
  try {
    assert.equal(session.user_id, owner, 'The temporary Clerk session has the wrong subject.');
    const { jwt } = await clerk('sessions/' + session.id + '/tokens', {});
    const claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    assert.ok(claims.sub === owner && claims.sid === session.id &&
      new URL(claims.iss).hostname === 'smiling-baboon-91.clerk.accounts.dev' &&
      claims.exp > Date.now() / 1000 && claims.exp - Date.now() / 1000 <= 120,
    'Unexpected QA session token claims.');
    const options = { headers: { authorization: 'Bearer ' + jwt, origin: preview } };
    const billing = render + '/api/subscriptions/' + workspace;
    const [status, history, team] = await Promise.all([
      jsonRequest(billing + '/renewal', 'Renewal status', options),
      jsonRequest(billing + '/payments', 'Payment history', options),
      jsonRequest(render + '/api/workspace-team/' + workspace + '/members', 'Team roster', options)
    ]);
    return { status, history, team };
  } finally {
    const revoked = await clerk('sessions/' + session.id + '/revoke', {});
    assert.equal(revoked.status, 'revoked', 'Temporary session revocation was not confirmed.');
  }
}

function checkLocalCycle(ledger, cycle, tier, periodStart, periodEnd) {
  assert.ok(cycle && ledger.amount_paise === tier.amount && cycle.included_allowance === tier.tokens &&
    Date.parse(ledger.period_start) === periodStart && Date.parse(ledger.period_end) === periodEnd &&
    Date.parse(cycle.period_start) === periodStart && Date.parse(cycle.period_end) === periodEnd,
  'The paid ledger and included-token cycle did not match the verified period.');
}

async function checkCapture(gateway, ledger, provider, amount) {
  const [invoice, payment] = await Promise.all([gateway.invoice(ledger.invoice_id), gateway.payment(ledger.payment_id)]);
  assert.ok(ledger.provider_subscription_id === provider &&
    invoice.id === ledger.invoice_id && invoice.subscription_id === provider && invoice.payment_id === ledger.payment_id &&
    invoice.status === 'paid' && invoice.currency === 'INR' && invoice.amount === amount && invoice.amount_paid === amount &&
    invoice.billing_start * 1000 === Date.parse(ledger.period_start) &&
    invoice.billing_end * 1000 === Date.parse(ledger.period_end) && invoice.paid_at * 1000 === Date.parse(ledger.provider_paid_at) &&
    payment.id === ledger.payment_id && payment.invoice_id === invoice.id && payment.order_id === invoice.order_id &&
    payment.status === 'captured' && payment.currency === 'INR' && payment.amount === amount && payment.amount_refunded === 0,
  'Razorpay Test Mode capture did not match the posted payment.');
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0] || '--preflight';
  assert.ok(args.length <= 1 && ['--preflight', '--authorized', '--effective'].includes(mode),
    'Use --preflight, --authorized or --effective.');
  assert.match(env.RAZORPAY_KEY_ID, /^rzp_test_[a-zA-Z0-9]+$/, 'Expected Razorpay Test Mode credentials.');
  const fixture = readFixture();
  const effective = mode === '--effective';
  const tier = effective ? starter : standard;
  assert.ok(fixture.owner && fixture.owner !== fixture.payer && fixture.standardConsent === fixture.owner &&
    fixture.currency === 'INR' && !fixture.review, 'The exact current owner, historical payer or review state did not match.');
  assert.ok(fixture.plan === tier.plan && fixture.amount === tier.amount &&
    fixture.payments.length === (effective ? 2 : 1) && fixture.paidCycles.length === fixture.payments.length,
  'The current plan or the number of posted payments and paid cycles did not match this phase.');
  const original = fixture.payments.find(payment => payment.payment_id === predecessorPayment);
  assert.equal(original?.invoice_id, predecessorInvoice, 'Expected the original Standard payment.');
  checkLocalCycle(original, fixture.paidCycles.find(cycle => cycle.source_payment_id === predecessorPayment),
    standard, Date.parse(original.period_start), boundary);
  for (const event of ['subscription.authenticated', 'subscription.activated', 'subscription.charged', 'subscription.cancelled']) {
    assert.ok(fixture.events.some(receipt => receipt.provider === predecessor && receipt.event === event),
      'Missing signed predecessor evidence for ' + event + '.');
  }
  if (!effective) {
    assert.ok(fixture.provider === predecessor && fixture.status === 'cancelled' && Date.parse(fixture.paidThrough) === boundary &&
      Date.now() < boundary, 'The paid Standard period must still be in effect.');
  }
  let replacement;
  if (mode === '--preflight') {
    assert.equal(fixture.replacements.length, 0, 'An open or effective replacement already exists.');
    assert.ok(Date.now() < cutoff, 'The original authorization window has expired.');
  } else {
    assert.equal(fixture.replacements.length, 1, 'Expected exactly one scheduled Starter replacement.');
    [replacement] = fixture.replacements;
    assert.ok(replacement.plan_version === starter.plan && replacement.downgrade_plan?.amount_paise === starter.amount &&
      replacement.downgrade_plan?.currency === 'INR' && replacement.consenting_user_id === fixture.owner &&
      replacement.downgrade_owner_user_id === fixture.payer && replacement.old_provider_subscription_id === predecessor &&
      replacement.downgrade_predecessor_payment_id === predecessorPayment &&
      Date.parse(replacement.scheduled_start_at) === boundary && replacement.downgrade_observed_at &&
      !replacement.cancel_requested_at && /^sub_[a-zA-Z0-9]+$/.test(replacement.provider_subscription_id),
    'Replacement did not match the original period, consenting owner and exact Starter terms.');
    const notices = fixture.notices.filter(notice => notice.replacement_id === replacement.id);
    assert.ok(notices.length === 1 && notices[0].owner_user_id === fixture.owner,
      'Expected one notice for the consenting owner of this replacement.');
  }

  const gateway = createSubscriptionGateway({
    keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET,
    fetchImpl(url, options) {
      assert.ok(options.method === 'GET' && new URL(url).origin === 'https://api.razorpay.com',
        'Provider verification permits only Razorpay Test Mode reads.');
      return request(url, options);
    }
  });
  const [health, oldMandate] = await Promise.all([
    jsonRequest(render + '/health', 'Render staging health'),
    gateway.get(predecessor),
    checkCapture(gateway, original, predecessor, standard.amount)
  ]);
  assert.ok(health.ok && health.environment === 'staging' && /^[a-f0-9]{40}$/.test(health.revision),
    'Expected a healthy staging deployment with a revision.');
  assert.ok(oldMandate.id === predecessor && oldMandate.status === 'cancelled' && oldMandate.paid_count === 1,
    'Expected the confirmed cancelled Standard mandate.');

  if (replacement) {
    const id = replacement.provider_subscription_id;
    const [mandate, invoices] = await Promise.all([gateway.get(id), gateway.invoices(id)]);
    assert.ok(mandate.id === id && matchesScheduledReplacement(mandate, replacement) && invoices.complete === true,
      'Razorpay did not confirm the scheduled replacement and its complete invoice history.');
    const recurring = invoices.items.filter(invoice => isRecurringPaidInvoice(invoice, starter.amount));
    if (effective) {
      assert.ok(fixture.provider === id && fixture.status === 'active' && replacement.activated_at &&
        mandate.status === 'active' && mandate.paid_count === 1 && recurring.length === 1,
      'Expected an effective Starter mandate with one posted recurring charge.');
      const ledger = fixture.payments.find(payment => payment.payment_id === recurring[0].payment_id);
      assert.equal(ledger?.invoice_id, recurring[0].id, 'Expected the exact Starter invoice in the ledger.');
      assert.ok(fixture.events.some(receipt => receipt.provider === id && receipt.event === 'subscription.charged' &&
        receipt.payment === ledger.payment_id && receipt.invoice === ledger.invoice_id),
      'Missing the signed charge receipt for the exact Starter payment and invoice.');
      const paidAt = Date.parse(ledger.provider_paid_at);
      assert.ok(paidAt >= boundary && paidAt <= Date.now() && paidAt < Date.parse(fixture.paidThrough),
        'The recurring payment was outside the required billing period.');
      checkLocalCycle(ledger, fixture.paidCycles.find(cycle => cycle.source_payment_id === ledger.payment_id),
        starter, boundary, Date.parse(fixture.paidThrough));
      await checkCapture(gateway, ledger, id, starter.amount);
    } else {
      assert.ok(!replacement.activated_at && replacement.provider_status === 'authenticated' &&
        mandate.status === 'authenticated' && mandate.paid_count === 0 && recurring.length === 0,
      'Expected observed authorization without a recurring charge.');
    }
  }

  const { status, history, team } = await readHostedOwner(fixture.owner);
  assert.ok(team.ownerUserId === fixture.owner && team.paidEntitlements?.planVersion === tier.plan &&
    team.paidEntitlements?.seatLimit === tier.seats && history.payments.length === fixture.payments.length &&
    !status.activeDowngradeConsentVersion, 'Hosted billing, seats or the active-downgrade flag did not match.');
  for (const ledger of fixture.payments) {
    const receipts = history.payments.filter(receipt => receipt.invoiceId === ledger.invoice_id);
    assert.ok(receipts.length === 1 && receipts[0].amount === ledger.amount_paise && receipts[0].currency === 'INR' &&
      Date.parse(receipts[0].periodStart) === Date.parse(ledger.period_start) &&
      Date.parse(receipts[0].periodEnd) === Date.parse(ledger.period_end),
    'Hosted payment history did not show the exact verified invoice.');
  }
  assert.ok(Number.isSafeInteger(fixture.claimedSeats) && fixture.claimedSeats >= 1 && fixture.claimedSeats <= tier.seats,
    'Active team members and seat reservations exceed the current plan limit.');
  if (mode === '--authorized') {
    assert.ok(status.renewal?.providerSubscriptionId === replacement.provider_subscription_id &&
      status.renewal.mandateAuthorized === true && status.renewal.authorized === false &&
      status.renewal.planId === starter.plan && status.renewal.amount === starter.amount &&
      team.scheduledDowngrade?.replacementId === replacement.id && team.scheduledDowngrade.seatLimit === starter.seats &&
      Date.parse(team.scheduledDowngrade.effectiveAt) === boundary,
    'Hosted status must show authorization and the future Starter seat limit while Standard remains effective.');
  } else {
    assert.ok(status.renewal === null && team.scheduledDowngrade === null, 'Unexpected hosted pending downgrade.');
  }
  console.log(JSON.stringify({
    mode: mode.slice(2), workspace, renderRevision: health.revision, plan: tier.plan, seats: tier.seats,
    claimedSeats: fixture.claimedSeats, includedTokens: tier.tokens,
    postedPayments: fixture.payments.length, paidThrough: fixture.paidThrough,
    scheduledDowngradeAvailable: Boolean(status.downgradeConsentVersion)
  }));
}

main().catch(error => {
  console.error('Staging downgrade verification failed: ' + error.message.split('\n')[0]);
  process.exitCode = 1;
});
