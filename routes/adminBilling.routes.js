const express = require('express');
const { asyncHandler } = require('../middleware/asyncHandler');
const { requirePlatformBillingAuthority, requirePlatformTeam, requireRecentPlatformOwner } = require('../middleware/platformTeam.middleware');
const { getUserPublicMetadata } = require('../services/clerkMetadata.service');
const service = require('../services/subscriptionBilling.service');
const { listBillingIssues, recordBillingIssueAction, listBillingIssueHistory } = require('../services/billingOperations.service');
const { listRecoveryReviews, readRecoveryReviewEvidence } = require('../services/paidUpgradeRecoveryWorker.service');

const { createClient } = require('@supabase/supabase-js');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { isRegionalMandateProvisioningTarget, provisionRegionalMandate } = require('../services/regionalMandateProvisioning.service');
const { createBillingGateway } = require('../services/billingGateway.service');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { isScopedInrPrepaidTarget } = require('../services/regionalPrepaidScope.service');
const {
  isRegionalReconciliationTarget, isRegionalOperatorPostingTarget, rehearseRegionalRechargeCapture, postReviewedRegionalRechargeCapture
} = require('../services/regionalRechargeReconciliation.service');

const router = express.Router();

const legacyAdminAccess = asyncHandler(async (req, res, next) => {
  if (!req.auth?.userId || req.auth.sessionType === 'demo') {
    return res.status(403).json({ error: 'admin_required' });
  }
  const metadata = await getUserPublicMetadata(req.auth.userId);
  if (metadata.role !== 'teviq_admin') {
    return res.status(403).json({ error: 'admin_required' });
  }
  next();
});

router.use(requirePlatformBillingAuthority({ legacyAccess: legacyAdminAccess }));

async function sendBillingRead(req, res, payload, missing = false, readDb) {
  if (req.platformTeamRole === 'platform_owner') {
    res.set('Cache-Control', 'private, no-store');
    let role;
    try {
      const db = readDb || service.dependencies().db;
      role = await service.result(db.rpc('platform_team_role', { p_user_id: req.auth.userId }));
    } catch {
      return res.status(503).json({ error: 'platform_access_unavailable' });
    }
    if (role !== 'platform_owner') return res.status(403).json({ error: 'platform_owner_required' });
  }
  return missing ? res.sendStatus(404) : res.json(payload);
}

router.post('/regional-mandates/:reviewId/provision', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const brandId = process.env.REGIONAL_MANDATE_PROVISIONING_TEST_BRAND;
  if (!isRegionalMandateProvisioningTarget(brandId)) return res.sendStatus(404);
  if (req.platformTeamRole !== 'platform_owner') return res.status(403).json({ error: 'platform_owner_required' });
  const { reviewId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(reviewId)) return res.sendStatus(400);
  try {
    const deps = service.enabled() ? service.dependencies() : {
      db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY),
      gateway: createSubscriptionGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET })
    };
    const status = await provisionRegionalMandate({ brandId, operatorId: req.auth.userId, reviewId }, deps);
    if (status === 'operator_unavailable') return res.status(403).json({ error: 'platform_owner_required' });
    if (status === 'provisioned' || status === 'already_provisioned') return sendBillingRead(req, res, { status }, false, deps.db);
    return res.status(409).json({ error: status });
  } catch {
    return res.status(503).json({ error: 'regional_mandate_provisioning_unconfirmed' });
  }
}));
const regionalReviewReasons = new Set([
  'provider_create_unconfirmed', 'adjustment_review_required', 'payment_conflict',
  'signed_capture_evidence_incomplete', 'capture_timing_review_required', 'provider_capture_verification_required'
]);
const quoteIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isQuoteId = value => typeof value === 'string' && quoteIdPattern.test(value);
const isQuoteOnlyRequest = req => isQuoteId(req.params.quoteId) && !Object.keys(req.query).length &&
  !req.headers['transfer-encoding'] && (!req.headers['content-length'] || req.headers['content-length'] === '0');
const recheckPlatformTeam = requirePlatformTeam();

async function recheckRecentPostingOwner(req, res) {
  let allowed = false;
  await recheckPlatformTeam(req, res, () => requireRecentPlatformOwner(req, res, () => { allowed = true; }));
  return allowed;
}

router.use('/regional-recharge-reviews', (_req, res, next) => {
  if (!service.enabled() && !isScopedInrPrepaidTarget(process.env.REGIONAL_PREPAID_REVIEW_TEST_BRAND)) {
    return res.status(503).json({ error: 'subscription_billing_unavailable' });
  }
  next();
});

function regionalRechargeDb() {
  return service.enabled() ? service.dependencies().db : createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

router.get('/regional-recharge-reviews', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const env = process.env;
  const brandId = env.REGIONAL_PREPAID_REVIEW_TEST_BRAND;
  if (env.NODE_ENV !== 'staging' || !isBillingTestDatabaseConfigured(env) ||
      new URL(env.SUPABASE_URL).origin !== 'https://eqhuiejxacgjmgrbubgw.supabase.co' ||
      env.PLATFORM_TEAM_STAGING_ENABLED !== 'true' || env.REGIONAL_PREPAID_REVIEW_TEST_ENABLED !== 'true' ||
      !brandId || brandId === 'teviq') {
    return res.sendStatus(404);
  }
  next();
}, requireRecentPlatformOwner, asyncHandler(async (req, res) => {
  const { afterQuoteId, ...unknown } = req.query;
  if (Object.keys(unknown).length || (afterQuoteId !== undefined && !isQuoteId(afterQuoteId))) return res.sendStatus(400);
  try {
    const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const data = await service.result(db.rpc('list_regional_prepaid_reviews', {
      p_brand: process.env.REGIONAL_PREPAID_REVIEW_TEST_BRAND,
      p_operator: req.auth.userId,
      p_after: afterQuoteId ?? null
    }));
    if (data?.status === 'operator_unavailable') return res.status(403).json({ error: 'platform_owner_required' });
    if (data?.status === 'workspace_unavailable') return res.sendStatus(404);
    const { entries, nextAfterQuoteId } = data || {};
    if (data?.status !== 'ok' || !Array.isArray(entries) || entries.length > 25 ||
        (nextAfterQuoteId !== null && (entries.length !== 25 || nextAfterQuoteId !== entries.at(-1)?.quoteId)) ||
        entries.some(entry => !isQuoteId(entry?.quoteId) || !['INR', 'USD'].includes(entry.currency) ||
          !Number.isSafeInteger(entry.totalMinor) || entry.totalMinor <= 0 || !regionalReviewReasons.has(entry.reason) ||
          typeof entry.creditPosted !== 'boolean')) {
      return res.status(503).json({ error: 'regional_recharge_reviews_unavailable' });
    }
    return sendBillingRead(req, res, {
      entries: entries.map(({ quoteId, currency, totalMinor, reason, creditPosted }) =>
        ({ quoteId, currency, totalMinor, reason, creditPosted })),
      nextAfterQuoteId
    }, false, db);
  } catch {
    return res.status(503).json({ error: 'regional_recharge_reviews_unavailable' });
  }
}));
router.post('/regional-recharge-reviews/:quoteId/rehearse', (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (!isRegionalReconciliationTarget(process.env.REGIONAL_PREPAID_REVIEW_TEST_BRAND)) return res.sendStatus(404);
  next();
}, requireRecentPlatformOwner, asyncHandler(async (req, res) => {
  const { quoteId } = req.params;
  if (!isQuoteOnlyRequest(req)) return res.sendStatus(400);
  try {
    const db = regionalRechargeDb();
    const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET });
    const status = await rehearseRegionalRechargeCapture({
      brandId: process.env.REGIONAL_PREPAID_REVIEW_TEST_BRAND, operatorId: req.auth.userId, quoteId
    }, { db, gateway });
    if (status === 'operator_unavailable') return res.status(403).json({ error: 'platform_owner_required' });
    if (status === 'review_unavailable') return res.status(409).json({ error: 'regional_reconciliation_review_required' });
    return requireRecentPlatformOwner(req, res, () => sendBillingRead(req, res, { quoteId, status, postingAttempted: false }, false, db));
  } catch {
    return res.status(503).json({ error: 'regional_reconciliation_unavailable' });
  }
}));
router.post('/regional-recharge-reviews/:quoteId/post', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const brandId = process.env.REGIONAL_PREPAID_REVIEW_TEST_BRAND;
  if (!isRegionalOperatorPostingTarget(brandId)) return res.sendStatus(404);
  if (!isQuoteOnlyRequest(req)) return res.sendStatus(400);
  const { quoteId } = req.params;

  try {
    const db = regionalRechargeDb();
    const gateway = createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET });
    const status = await postReviewedRegionalRechargeCapture({ brandId, operatorId: req.auth.userId, quoteId }, {
      db, gateway, authorizePosting: () => recheckRecentPostingOwner(req, res)
    });
    if (res.headersSent) return;
    if (status === 'operator_unavailable') return res.status(403).json({ error: 'platform_owner_required' });
    if (status === 'posted' || status === 'already_posted') return sendBillingRead(req, res, { quoteId, status }, false, db);
    return res.status(409).json({ quoteId, error: 'regional_reconciliation_review_required' });
  } catch (error) {
    if (res.headersSent) return;
    if (error?.message === 'regional_reconciliation_posting_unconfirmed') {
      return res.status(503).json({ quoteId, error: 'regional_reconciliation_posting_unconfirmed', retryWithSameQuoteId: true });
    }
    return res.status(503).json({ error: 'regional_reconciliation_unavailable' });
  }
}));
router.use((_req, res, next) => {
  if (!service.enabled()) {
    return res.status(503).json({ error: 'subscription_billing_unavailable' });
  }
  next();
});

router.get('/issues', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  return sendBillingRead(req, res, await listBillingIssues(service));
}));
router.get('/wallet-alert-delivery', asyncHandler(async (req, res) => {
  const brand = process.env.BILLING_ALERT_EMAIL_STAGING_BRAND_ID;
  if (!require('../services/walletAlertEmail.service').isIsolatedEmailStaging(process.env) || !brand || brand === 'teviq') {
    return res.sendStatus(404);
  }
  res.set('Cache-Control', 'no-store');
  const { db } = service.dependencies();
  return sendBillingRead(req, res, await service.result(db.rpc('wallet_alert_delivery_review', { p_brand: brand })));
}));
router.get('/upgrade-reviews', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { db } = service.dependencies();
  return sendBillingRead(req, res, await listRecoveryReviews(db));
}));
router.get('/upgrade-reviews/:quoteId', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { quoteId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(quoteId)) return res.sendStatus(400);
  const { db } = service.dependencies();
  const evidence = await readRecoveryReviewEvidence(db, quoteId);
  return sendBillingRead(req, res, evidence, !evidence);
}));
router.get('/wallet-recharge-issues', asyncHandler(async (req, res) => {
  const { db } = service.dependencies();
  const { listWalletRechargeIssues } = require('../services/walletRechargeIssues.service');
  return sendBillingRead(req, res, await listWalletRechargeIssues(db));
}));
router.get('/wallet-recharge-issues/lookup', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletRecharge.service').enabled()) return res.sendStatus(404);
  const { reference } = req.query;
  if (typeof reference !== 'string' || !/^(?:pay_[A-Za-z0-9]{1,100}|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(reference)) {
    return res.sendStatus(400);
  }
  const { db } = service.dependencies();
  const { findWalletRecharge } = require('../services/walletRechargeIssues.service');
  const recharge = await findWalletRecharge(db, process.env.WALLET_RECHARGE_TEST_BRAND, reference);
  return sendBillingRead(req, res, { recharge }, !recharge);
}));
router.get('/wallet-auto-topup-reviews', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletAutoTopupCapture.service').enabled()) {
    return res.status(503).json({ error: 'wallet_auto_topup_recovery_unavailable' });
  }
  const { db } = service.dependencies();
  const { listRecoveryReviews: listAutoTopupReviews } = require('../services/walletAutoTopupRecovery.service');
  return sendBillingRead(req, res, await listAutoTopupReviews(db));
}));
router.get('/wallet-auto-topup-reviews/:reservationId', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletAutoTopupCapture.service').enabled()) {
    return res.status(503).json({ error: 'wallet_auto_topup_recovery_unavailable' });
  }
  const { reservationId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reservationId)) return res.sendStatus(400);
  const { db } = service.dependencies();
  const { readReviewEvidence } = require('../services/walletAutoTopupFinancialReview.service');
  const evidence = await readReviewEvidence(db, reservationId);
  return sendBillingRead(req, res, evidence, !evidence);
}));
router.post('/wallet-auto-topup-reviews/:reservationId/reverse-full-refund', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletAutoTopupCapture.service').enabled()) {
    return res.status(503).json({ error: 'wallet_auto_topup_recovery_unavailable' });
  }
  const { reservationId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(reservationId)) return res.sendStatus(400);
  const { reverseFullRefund } = require('../services/walletAutoTopupFinancialReview.service');
  const state = await reverseFullRefund({
    reservationId, operatorUserId: req.auth.userId, requirePlatformOwner: req.platformTeamRole === 'platform_owner'
  }, service.dependencies());
  if (state === 'platform_owner_required') return res.status(403).json({ error: state });
  if (state === 'not_found') return res.sendStatus(404);
  if (!['reversed','already_reversed'].includes(state)) return res.status(409).json({ error: state });
  return res.json({ status: state });
}));
router.get('/wallet-recharge-issues/:rechargeId/refunds', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { rechargeId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(rechargeId)) return res.sendStatus(400);
  const { db } = service.dependencies();
  const { listWalletRefundEvidence } = require('../services/walletRechargeIssues.service');
  return sendBillingRead(req, res, await listWalletRefundEvidence(db, rechargeId));
}));
router.post('/wallet-recharge-issues/:rechargeId/reverse-full-refund', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletRecharge.service').enabled()) return res.status(503).json({ error: 'wallet_recharge_unavailable' });
  const { rechargeId } = req.params;
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(rechargeId)) return res.sendStatus(400);
  const refundId = req.body?.refundId;
  if (refundId != null && (typeof refundId !== 'string' || !/^rfnd_[A-Za-z0-9]+$/.test(refundId))) return res.sendStatus(400);
  const { db } = service.dependencies();
  const { reverseFullRefund } = require('../services/walletRefundReview.service');
  const status = await reverseFullRefund({
    rechargeId, refundId, operatorUserId: req.auth.userId, requirePlatformOwner: req.platformTeamRole === 'platform_owner'
  }, { db });
  if (status === 'platform_owner_required') return res.status(403).json({ error: status });
  if (status === 'not_found') return res.sendStatus(404);
  if (!['reversed', 'already_reversed'].includes(status)) return res.status(409).json({ error: status });
  return res.json({ status });
}));
router.post('/wallet-recharge-issues/:rechargeId/recover-order', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletRecharge.service').enabled())
    return res.status(503).json({error:'wallet_recharge_unavailable'});
  try {
    const {recover} = require('../services/walletOrderRecovery.service');
    return res.json(await recover({rechargeId:req.params.rechargeId,
      orderId:req.body?.orderId,operatorUserId:req.auth.userId,
      requirePlatformOwner:req.platformTeamRole==='platform_owner'}));
  } catch (error) {
    if (error.message === 'invalid_recovery_request') return res.sendStatus(400);
    if (error.message === 'platform_owner_required') return res.status(403).json({error:error.message});
    if (error.message === 'recharge_not_found') return res.sendStatus(404);
    if (['recharge_requires_review','recharge_recovery_conflict','provider_order_mismatch'].includes(error.message))
      return res.status(409).json({error:error.message});
    throw error;
  }
}));
router.post('/wallet-recharge-issues/:rechargeId/find-order', asyncHandler(async (req,res)=>{
  res.set('Cache-Control', 'no-store');
  if (!require('../services/walletRecharge.service').enabled())
    return res.status(503).json({error:'wallet_recharge_unavailable'});
  try {
    const {recoverByReceipt}=require('../services/walletOrderRecovery.service');
    return res.json(await recoverByReceipt({rechargeId:req.params.rechargeId,
      operatorUserId:req.auth.userId,requirePlatformOwner:req.platformTeamRole==='platform_owner'}));
  }catch(error){
    if(error.message==='invalid_recovery_request')return res.sendStatus(400);
    if(error.message==='platform_owner_required')return res.status(403).json({error:error.message});
    if(error.message==='recharge_not_found')return res.sendStatus(404);
    if(['recharge_requires_review','recharge_recovery_conflict',
      'provider_order_not_found','multiple_provider_orders_require_review'].includes(error.message))
      return res.status(409).json({error:error.message});
    throw error;
  }
}));

router.use('/issues/:subscriptionId/actions', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/issues/:subscriptionId/actions', asyncHandler(async (req, res) => {
  return sendBillingRead(req, res, await listBillingIssueHistory(service, req.params.subscriptionId));
}));

router.post('/issues/:subscriptionId/actions', asyncHandler(async (req, res) => {
  try {
    const action = await recordBillingIssueAction(service, {
      subscriptionId: req.params.subscriptionId,
      reason: req.body?.reason,
      action: req.body?.action,
      operatorUserId: req.auth.userId,
      requirePlatformOwner: req.platformTeamRole === 'platform_owner'
    });
    return res.status(201).json({ action });
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
    throw error;
  }
}));

module.exports = router;
