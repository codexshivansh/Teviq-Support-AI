const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const billing = require('./subscriptionBilling.service');
const upgrade = require('./paidUpgradeMandate.service');
const { createSubscriptionGateway } = require('./subscriptionGateway.service');

const STAGING_SUPABASE = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const WORK_PER_TICK = 3;
const OVERDUE_REVIEW_MS = 5 * 60 * 1000;
const REVIEW_PAGE_SIZE = 50;
const REVIEW_FILTER = 'recovery_review_at.not.is.null,paid_handoff_hold_at.not.is.null,' +
  'proration_financial_review_at.not.is.null,proration_partial_review_at.not.is.null';

function stagingEnabled(env) {
  return env.NODE_ENV === 'staging' && env.BILLING_TEST_ENABLED === 'true' &&
    env.AI_TRIAL_METERING_ENABLED === 'true' && env.AI_WALLET_FOUNDATION_ENABLED === 'true' &&
    env.BILLING_TEST_PAID_UPGRADE_ENABLED === 'true' && env.SUPABASE_URL?.replace(/\/$/, '') === STAGING_SUPABASE &&
    Boolean(env.SUPABASE_SERVICE_ROLE_KEY) && /^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') &&
    Boolean(env.RAZORPAY_KEY_SECRET);
}

function createRecoveryWorker({ db, gateway, recover = upgrade.recover, now = Date.now, report = console.error }) {
  let running = false;
  let stopped = false;

  async function drain() {
    if (running || stopped) return;
    running = true;
    try {
      for (let index = 0; index < WORK_PER_TICK && !stopped; index++) {
        const lease = randomUUID();
        const [job] = await billing.result(db.rpc('claim_paid_upgrade_recovery', { p_lease: lease }));
        if (!job) break;
        let result;
        try {
          result = await recover({ brandId: job.brand_id, userId: job.owner_user_id, quoteId: job.quote_id }, { db, gateway });
        } catch {
          result = now() >= Date.parse(job.period_end) + OVERDUE_REVIEW_MS ? 'review' : 'retry';
        }
        const saved = await billing.result(db.rpc('finish_paid_upgrade_recovery', {
          p_quote: job.quote_id, p_lease: lease, p_result: result
        }));
        if (saved && result === 'review') report('[paid-upgrade-recovery] Billing review required');
        if (!saved) report('[paid-upgrade-recovery] Lease completion unconfirmed');
      }
    } catch {
      report('[paid-upgrade-recovery] Worker unavailable; outstanding leases can be reclaimed');
    } finally {
      running = false;
    }
  }

  return { drain, stop: () => { stopped = true; } };
}

async function listRecoveryReviews(db) {
  const rows = await billing.result(db.from('billing_paid_upgrade_intents')
    .select('quote_id,subscription_id,proration_outcome,proration_financial_review_at,proration_financial_review_reason,proration_provider_refunded_paise,proration_partial_review_at,paid_handoff_hold_reason,paid_handoff_candidate_closed_at,recovery_review_at')
    .or(REVIEW_FILTER)
    .order('recovery_review_at', { ascending: true, nullsFirst: true })
    .order('paid_handoff_hold_at', { ascending: true })
    .order('quote_id', { ascending: true })
    .limit(REVIEW_PAGE_SIZE + 1));
  return { reviews: rows.slice(0, REVIEW_PAGE_SIZE), truncated: rows.length > REVIEW_PAGE_SIZE };
}

async function readRecoveryReviewEvidence(db, quoteId) {
  const intent = await billing.result(db.from('billing_paid_upgrade_intents')
    .select('quote_id,subscription_id,proration_link_id,proration_payment_id,proration_provider_refunded_paise,applied_at')
    .eq('quote_id', quoteId).or(REVIEW_FILTER).maybeSingle());
  if (!intent) return null;

  const [quote, refunds, observations] = await Promise.all([
    billing.result(db.from('billing_paid_upgrade_quotes')
      .select('total_paise,currency,period_end').eq('id', quoteId).eq('subscription_id', intent.subscription_id).single()),
    billing.result(db.from('billing_paid_upgrade_refunds')
      .select('provider_refund_id,provider_payment_id,amount_paise,currency,recorded_at').eq('quote_id', quoteId)
      .order('recorded_at', { ascending: false }).order('provider_refund_id').limit(REVIEW_PAGE_SIZE + 1)),
    billing.result(db.from('billing_paid_upgrade_dispute_observations')
      .select('id,provider_dispute_id,status,phase,amount_paise,amount_deducted_paise,observed_at,billing_paid_upgrade_disputes!inner(quote_id)')
      .eq('billing_paid_upgrade_disputes.quote_id', quoteId)
      .order('observed_at', { ascending: false }).order('id').limit(REVIEW_PAGE_SIZE + 1))
  ]);
  return {
    intent, quote,
    refunds: refunds.slice(0, REVIEW_PAGE_SIZE),
    disputeObservations: observations.slice(0, REVIEW_PAGE_SIZE).map(({ billing_paid_upgrade_disputes, ...observation }) => observation),
    truncated: refunds.length > REVIEW_PAGE_SIZE || observations.length > REVIEW_PAGE_SIZE
  };
}

function startPaidUpgradeRecoveryWorker() {
  const env = process.env;
  if (!stagingEnabled(env)) return () => {};
  const db = createClient(STAGING_SUPABASE, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const gateway = createSubscriptionGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  const worker = createRecoveryWorker({ db, gateway });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 30000);
  timer.unref();
  return () => {
    clearInterval(timer);
    worker.stop();
  };
}

module.exports = { stagingEnabled, createRecoveryWorker, listRecoveryReviews, readRecoveryReviewEvidence, startPaidUpgradeRecoveryWorker };
