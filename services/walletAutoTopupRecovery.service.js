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
  reconcileLateMandate = walletMandate.reconcileStandardCapture,
  reconcileVerifiedMandate = walletMandate.reconcileVerifiedMandate, report = console.error }) {
  let active;
  let stopped = false;
  const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
  const deps = { db, gateway };

  async function recoverMandates(queue, label, reconcileJob) {
    if (!walletMandate.managementEnabled(brandId, env)) return null;

    const summary = { recovered: 0, pending: 0, errors: 0 };
    try {
      const jobs = await result(db.rpc(queue, { p_brand: brandId }));
      for (const job of jobs) {
        if (stopped) break;
        try {
          const state = await reconcileJob(job);
          if (state === 'confirmed') summary.recovered++;
          else if (state === 'pending') summary.pending++;
          else if (state !== 'unchanged') throw new Error('Unexpected mandate recovery state');
        } catch {
          summary.errors++;
          report(`[wallet-auto-topup-recovery] ${label} could not be reconciled`);
        }
      }
    } catch {
      summary.errors++;
      report(`[wallet-auto-topup-recovery] ${label} queue unavailable`);
    }
    return summary;
  }

  function recoverLateMandates() {
    return recoverMandates('claim_unresolved_wallet_checkout_recovery', 'Late mandate', job =>
      reconcileLateMandate(job.order_id, job.payment_id, { ...deps, recoverLateCheckout: true }, env));
  }

  function recoverVerifiedMandates() {
    return recoverMandates('claim_verified_wallet_mandate_recovery', 'Verified mandate', job =>
      reconcileVerifiedMandate({ brandId, consentId: job.consent_id, userId: job.owner_user_id }, deps));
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
      active = Promise.all([recoverDebits(), recoverLateMandates(), recoverVerifiedMandates()])
        .then(([debits, lateMandates, verifiedMandates]) => ({ debits, lateMandates, verifiedMandates }))
        .finally(() => { active = undefined; });
    }
    return active;
  }

  return { drain, stop: () => { stopped = true; } };
}

async function listUnresolvedMandateCheckouts(db, env = process.env) {
  const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
  if (!walletMandate.managementEnabled(brandId, env)) return null;

  const checkedAt = new Date(Date.now()).toISOString();
  const rows = await result(db.from('ai_wallet_auto_topup_registrations')
    .select('provider_order_id,checkout_expires_at,mandate_expires_at,ai_wallet_auto_topup_consents!inner(brand_id)')
    .eq('checkout_kind', 'standard_checkout')
    .eq('ai_wallet_auto_topup_consents.brand_id', brandId)
    .not('checkout_opened_at', 'is', null)
    .not('ai_wallet_auto_topup_consents.disabled_at', 'is', null)
    .is('ai_wallet_auto_topup_consents.verified_at', null)
    .is('ai_wallet_auto_topup_consents.provider_revoked_at', null)
    .is('late_token_closed_at', null)
    .lte('checkout_expires_at', checkedAt).gt('mandate_expires_at', checkedAt)
    .order('checkout_expires_at').order('provider_order_id').limit(REVIEW_PAGE_SIZE + 1));
  return {
    reviews: rows.slice(0, REVIEW_PAGE_SIZE).map(row => ({
      brandId,
      providerOrderId: row.provider_order_id,
      checkoutExpiredAt: row.checkout_expires_at,
      mandateExpiresAt: row.mandate_expires_at
    })),
    truncated: rows.length > REVIEW_PAGE_SIZE
  };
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

module.exports = { createRecoveryWorker, listRecoveryReviews, listUnresolvedMandateCheckouts, startWalletAutoTopupRecoveryWorker };
