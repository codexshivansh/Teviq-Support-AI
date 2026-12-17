const { randomUUID } = require('node:crypto');
const { createClient } = require('@supabase/supabase-js');
const { createBillingGateway } = require('./billingGateway.service');
const capture = require('./walletAutoTopupCapture.service');
const walletMandate = require('./walletAutoTopupRegistration.service');

const WORK_PER_TICK = 3;
const REVIEW_PAGE_SIZE = 50;
const EVIDENCE_CONFLICTS = new Set([
  'wallet_auto_topup_invalid_provider_identity',
  'wallet_auto_topup_dispatch_unverified',
  'wallet_auto_topup_order_evidence_mismatch',
  'wallet_auto_topup_incomplete_payment_evidence',
  'wallet_auto_topup_duplicate_capture',
  'wallet_auto_topup_capture_evidence_mismatch',
  'wallet_review_hold'
]);

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

function createRecoveryWorker({ db, gateway, env = {}, reconcile = capture.reconcile,
  reconcileLateMandate = walletMandate.reconcileStandardCapture, report = console.error }) {
  let active;
  let stopped = false;

  async function recoverLateMandates() {
    const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
    if (!walletMandate.enabled(brandId, env)) return null;

    const summary = { recovered: 0, pending: 0, errors: 0 };
    try {
      const jobs = await result(db.rpc('claim_late_wallet_mandate_recovery', { p_brand: brandId }));
      for (const job of jobs) {
        if (stopped) break;
        try {
          const state = await reconcileLateMandate(job.order_id, job.payment_id, { db, gateway }, env);
          if (state === 'disabled') summary.recovered++;
          else if (state === 'late_revocation_pending') summary.pending++;
          else throw new Error('Unexpected late mandate recovery state');
        } catch {
          summary.errors++;
          report('[wallet-auto-topup-recovery] Late mandate could not be reconciled');
        }
      }
    } catch {
      summary.errors++;
      report('[wallet-auto-topup-recovery] Late mandate queue unavailable');
    }
    return summary;
  }

  async function recoverDebits() {
    const summary = { recovered: 0, pending: 0, errors: 0 };
    try {
      for (let index = 0; index < WORK_PER_TICK && !stopped; index++) {
        const lease = randomUUID();
        const [job] = await result(db.rpc('claim_wallet_auto_topup_recovery', { p_lease: lease }));
        if (!job) break;

        let outcome;
        try {
          const state = await reconcile(job.order_id, null, { db, gateway, recoverRefundEvidence: true });
          if (state === 'closed_refunded') {
            // The closure transaction also clears the read-back lease.
            summary.recovered++;
            continue;
          }
          outcome = state === 'posted' || state === 'already_posted' ? 'settled'
            : state === 'pending' ? 'pending' : 'evidence_conflict';
        } catch (error) {
          outcome = error?.message === 'wallet_auto_topup_refund_requires_review' ? 'refund'
            : EVIDENCE_CONFLICTS.has(error?.message) ? 'evidence_conflict' : 'unavailable';
        }
        const saved = await result(db.rpc('finish_wallet_auto_topup_recovery', {
          p_id: job.reservation_id, p_lease: lease, p_result: outcome
        }));
        if (saved && outcome === 'settled') summary.recovered++;
        else if (saved && outcome === 'pending') summary.pending++;
        else summary.errors++;
        if (!saved) report('[wallet-auto-topup-recovery] Lease completion unconfirmed');
      }
    } catch {
      summary.errors++;
      report('[wallet-auto-topup-recovery] Worker unavailable; outstanding leases can be reclaimed');
    }
    return summary;
  }

  function drain() {
    if (stopped) return Promise.resolve(null);
    if (!active) {
      active = Promise.all([recoverDebits(), recoverLateMandates()])
        .then(([debits, lateMandates]) => ({ debits, lateMandates }))
        .finally(() => { active = undefined; });
    }
    return active;
  }

  return { drain, stop: () => { stopped = true; } };
}

async function listRecoveryReviews(db) {
  const rows = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,brand_id,currency,total_paise,provider_order_id,dispatch_claimed_at,recovery_review_at,recovery_review_reason,recovery_next_at,financial_review_at,financial_review_reason')
    .or('and(financial_review_at.not.is.null,financial_resolved_at.is.null),and(completed_at.is.null,released_at.is.null,recovery_review_at.not.is.null)')
    .order('financial_review_at', { ascending: true, nullsFirst: false })
    .order('recovery_review_at', { ascending: true }).order('id', { ascending: true })
    .limit(REVIEW_PAGE_SIZE + 1));
  return { reviews: rows.slice(0, REVIEW_PAGE_SIZE), truncated: rows.length > REVIEW_PAGE_SIZE };
}

function startWalletAutoTopupRecoveryWorker(env = process.env) {
  if (!capture.enabled(env)) return null;
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const gateway = createBillingGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  const worker = createRecoveryWorker({ db, gateway, env });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 30000);
  timer.unref();
  return {
    drain: worker.drain,
    stop() {
      clearInterval(timer);
      worker.stop();
    }
  };
}

module.exports = { createRecoveryWorker, listRecoveryReviews, startWalletAutoTopupRecoveryWorker };
