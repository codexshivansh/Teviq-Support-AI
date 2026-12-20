const express = require("express");
const {
  runDelayCheck,
  runCartRecoveryCheck,
  runInstagramTokenRefresh
} = require("../controllers/internal.controller");
const { asyncHandler } = require("../middleware/asyncHandler");

const router = express.Router();

router.post("/run-delay-check", asyncHandler(runDelayCheck));
router.post("/run-cart-recovery-check", asyncHandler(runCartRecoveryCheck));
router.post("/refresh-instagram-tokens", asyncHandler(runInstagramTokenRefresh));

router.post('/reconcile-billing', asyncHandler(async (req, res) => {
  if (!res.locals.billingScheduler) return res.sendStatus(403);
  const service = require('../services/subscriptionBilling.service');
  const deps = service.dependencies();
  const rows = await service.result(deps.db.rpc('billing_provider_subscription_candidates', { p_limit: 25, p_for_issues: false }));
  const summary = { checked: 0, pending: 0 };
  async function recordAttempt(table, id) {
    try {
      await service.result(deps.db.from(table)
        .update({ last_checked_at: new Date().toISOString() }).eq('id', id));
      return true;
    } catch {
      return false;
    }
  }
  for (const row of rows) {
    try {
      await service.reconcile(row, deps);
      summary.checked++;
    } catch {
      summary.pending++;
      await recordAttempt('billing_subscriptions', row.id);
    }
  }
  const renewal = require('../services/renewalMandate.service');
  const replacements = await service.result(deps.db.from('billing_mandate_replacements')
    .select('id,subscription_id').is('activated_at',null).is('closed_at',null)
    .order('last_checked_at',{ascending:true,nullsFirst:true}).limit(25));
  for (const replacement of replacements) {
    let refreshed = false;
    try {
      await renewal.refreshProviderReplacement({
        subscriptionId: replacement.subscription_id, replacementId: replacement.id
      }, deps);
      refreshed = true;
    } catch {
      // Continue processing other mandates and surface this attempt as pending.
    }
    const recorded = await recordAttempt('billing_mandate_replacements', replacement.id);
    if (refreshed && recorded) summary.checked++;
    else summary.pending++;
  }
  res.json(summary);
}));

async function reconcileAutomaticWallet(req) {
  const { enabled } = require('../services/walletAutoTopupCapture.service');
  if (!enabled()) return null;
  const worker = req.app.locals.walletAutoTopupRecovery;
  const summary = await worker?.drain();
  if (!summary) throw new Error('Wallet recovery worker unavailable');
  const { debits, lateMandates, verifiedMandates } = summary;
  return { debits, lateMandates, verifiedMandates };
}

router.post('/reconcile-wallet', asyncHandler(async (req, res) => {
  if (!res.locals.billingScheduler) return res.sendStatus(403);
  const { reconcileOpenRecharge } = require('../services/walletRecharge.service');
  const { recoverFundedGroqReceipts } = require('../services/aiUsageReconciliation.service');
  const { widgetReplayCleanupEnabled, createWidgetChatOperations } = require('../services/widgetChatOperation.service');
  const [auto, manualRecharges, aiUsage, expiredWidgetOperations] = await Promise.all([
    reconcileAutomaticWallet(req), reconcileOpenRecharge(), recoverFundedGroqReceipts(),
    widgetReplayCleanupEnabled() ? createWidgetChatOperations().purge() : null
  ]);
  if (!auto && !manualRecharges && !aiUsage && expiredWidgetOperations === null) return res.json({ status: 'disabled' });
  res.json({ status: 'completed', debits: auto?.debits ?? null, lateMandates: auto?.lateMandates ?? null,
    verifiedMandates: auto?.verifiedMandates ?? null,
    ...(manualRecharges ? { manualRecharges } : {}), ...(aiUsage ? { aiUsage } : {}),
    ...(expiredWidgetOperations !== null ? { expiredWidgetOperations } : {}) });
}));

router.get('/billing-issues', asyncHandler(async (req, res) => {
  const service = require('../services/subscriptionBilling.service');
  if (!service.enabled()) return res.status(503).json({ message: 'Subscription billing is not enabled.' });
  const { listBillingIssues } = require('../services/billingOperations.service');
  const upgradeRecovery = require('../services/paidUpgradeRecoveryWorker.service');
  const { providerEvidenceEnabled } = require('../services/paidUpgradeMandate.service');
  const upgradeDb = providerEvidenceEnabled() ? service.dependencies().db : null;
  const [report, recovery] = await Promise.all([
    listBillingIssues(service),
    upgradeDb ? upgradeRecovery.listRecoveryReviews(upgradeDb) : null
  ]);
  res.set('Cache-Control', 'no-store');
  if (res.locals.billingScheduler) {
    return res.json({
      scanned: report.scanned,
      truncated: report.truncated || Boolean(recovery?.truncated || report.walletMandateClosures?.truncated),
      issues: [
        ...report.issues.map(({ severity }) => ({ severity })),
        ...(report.walletMandateClosures?.reviews.map(() => ({ severity: 'warning' })) || []),
        ...(recovery?.reviews.map(() => ({ severity: 'critical' })) || [])
      ]
    });
  }
  return res.json(recovery ? { ...report, paidUpgradeRecovery: recovery } : report);
}));
router.get('/ai-usage-issues', asyncHandler(async (req, res) => {
  if (process.env.NODE_ENV === 'production' ||
      process.env.AI_FUNDED_USAGE_ENABLED !== 'true' ||
      process.env.AI_WALLET_FOUNDATION_ENABLED !== 'true') {
    return res.status(503).json({ message: 'Funded AI usage is not enabled.' });
  }
  const { createClient } = require('@supabase/supabase-js');
  const { listStaleReservations, parseStaleReservationCursor } = require('../services/aiUsageReconciliation.service');
  const cursor = req.query.after;
  const after = cursor === undefined ? null : parseStaleReservationCursor(cursor);
  res.set('Cache-Control', 'no-store');
  if (cursor !== undefined && !after) {
    return res.status(400).json({ message: 'Invalid reconciliation cursor.' });
  }
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
  res.json(await listStaleReservations(db, Date.now(), after));
}));
router.use((error, req, res, next) => {
  if (!res.locals.billingScheduler || res.headersSent) return next(error);
  console.error('[billingScheduler] Request failed:', req.method, req.path);
  return res.status(503).json({ message: 'Billing scheduler could not complete the request.' });
});
module.exports = router;
