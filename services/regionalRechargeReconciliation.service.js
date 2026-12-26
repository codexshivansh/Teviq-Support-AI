const { isDeepStrictEqual } = require('node:util');
const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { inrRechargePriceVersion, isScopedInrPrepaidTarget, matchesScopedInrAmount } = require('./regionalPrepaidScope.service');
const { readRegionalPrepaidRechargeCapture } = require('./regionalRechargeCapture.service');

const quoteIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const testKeyPattern = /^rzp_test_[A-Za-z0-9]{1,80}$/;

function isRegionalReconciliationTarget(brandId, env = process.env) {
  return typeof brandId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(brandId) && brandId !== 'teviq' &&
    creditOfferEnabled(env) && (env.BILLING_TEST_ENABLED === 'true' || isScopedInrPrepaidTarget(brandId, env)) &&
    env.PLATFORM_TEAM_STAGING_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_REVIEW_TEST_ENABLED === 'true' && env.REGIONAL_PREPAID_REVIEW_TEST_BRAND === brandId &&
    env.REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED === 'true' && testKeyPattern.test(env.RAZORPAY_KEY_ID || '');
}

function isRegionalOperatorPostingTarget(brandId, env = process.env) {
  return isRegionalReconciliationTarget(brandId, env) && env.REGIONAL_PREPAID_OPERATOR_POSTING_TEST_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_POSTING_TEST_ENABLED === 'true' && env.REGIONAL_PREPAID_POSTING_TEST_BRAND === brandId;
}

function reconciliationScope({ brandId, operatorId, quoteId }, { gateway, env }) {
  if (!isRegionalReconciliationTarget(brandId, env) || gateway?.keyId !== env.RAZORPAY_KEY_ID ||
      typeof operatorId !== 'string' || !/^user_[A-Za-z0-9]{1,195}$/.test(operatorId) ||
      typeof quoteId !== 'string' || !quoteIdPattern.test(quoteId)) {
    throw new Error('regional_reconciliation_unavailable');
  }
  return { p_brand: brandId, p_operator: operatorId, p_quote: quoteId, p_test_key_id: gateway.keyId };
}

async function readEvidence(db, rpc, scope) {
  const { data, error } = await db.rpc(rpc, scope);
  if (error || !['ready', 'operator_unavailable', 'review_unavailable'].includes(data?.status)) {
    throw new Error('regional_reconciliation_unavailable');
  }
  return data;
}

async function verifyEvidence(evidence, scope, gateway, env) {
  const { quote, receipt } = evidence || {};
  if (quote?.rechargeId !== scope.p_quote || quote.workspaceId !== scope.p_brand ||
      (isScopedInrPrepaidTarget(scope.p_brand, env) &&
        (quote.priceVersion !== inrRechargePriceVersion || !matchesScopedInrAmount(quote.currency, quote.totalMinor))) ||
      !/^pay_[A-Za-z0-9]{1,80}$/.test(receipt?.providerPaymentId || '') ||
      !Number.isSafeInteger(receipt.paymentCreatedEpoch) || receipt.paymentCreatedEpoch <= 0) {
    throw new Error('regional_reconciliation_unavailable');
  }
  await readRegionalPrepaidRechargeCapture({ workspaceId: scope.p_brand, quote, gateway, signedReceipt: receipt });
}

async function rehearseRegionalRechargeCapture(input, { db, gateway, env = process.env }) {
  const scope = reconciliationScope(input, { gateway, env });
  const rpc = 'read_regional_prepaid_reconciliation_evidence';
  const initial = await readEvidence(db, rpc, scope);
  if (initial.status !== 'ready') return initial.status;
  await verifyEvidence(initial.evidence, scope, gateway, env);
  const confirmed = await readEvidence(db, rpc, scope);
  if (confirmed.status !== 'ready') return confirmed.status;
  return isDeepStrictEqual(confirmed.evidence, initial.evidence) ? 'capture_verified' : 'review_unavailable';
}

// The caller revalidates the Clerk session after the provider reads. The
// atomic RPC independently checks the current database authority and evidence.
async function postReviewedRegionalRechargeCapture(input, { db, gateway, authorizePosting, env = process.env }) {
  const scope = reconciliationScope(input, { gateway, env });
  if (!isRegionalOperatorPostingTarget(scope.p_brand, env) || typeof authorizePosting !== 'function') {
    throw new Error('regional_reconciliation_unavailable');
  }
  const initial = await readEvidence(db, 'read_regional_prepaid_operator_posting_evidence', scope);
  if (initial.status !== 'ready') return initial.status;
  await verifyEvidence(initial.evidence, scope, gateway, env);
  if (await authorizePosting() !== true) return 'operator_unavailable';
  if (!isRegionalOperatorPostingTarget(scope.p_brand, env)) throw new Error('regional_reconciliation_unavailable');
  let result;
  try {
    result = await db.rpc('post_reviewed_regional_prepaid_capture', { ...scope, p_evidence: initial.evidence });
  } catch {
    throw new Error('regional_reconciliation_posting_unconfirmed');
  }
  const { data, error } = result ?? {};
  if (error || !['posted', 'already_posted', 'operator_unavailable', 'review_unavailable', 'review_mismatch',
    'capture_mismatch', 'capture_receipt_required', 'adjustment_review_required', 'capture_timing_review_required',
    'payment_conflict'].includes(data)) throw new Error('regional_reconciliation_posting_unconfirmed');
  return data;
}

module.exports = {
  isRegionalReconciliationTarget, isRegionalOperatorPostingTarget, rehearseRegionalRechargeCapture, postReviewedRegionalRechargeCapture
};
