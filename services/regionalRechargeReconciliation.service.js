const { isDeepStrictEqual } = require('node:util');
const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { readRegionalPrepaidRechargeCapture } = require('./regionalRechargeCapture.service');

const quoteIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const testKeyPattern = /^rzp_test_[A-Za-z0-9]{1,80}$/;

function isRegionalReconciliationTarget(brandId, env = process.env) {
  return typeof brandId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(brandId) && brandId !== 'teviq' &&
    creditOfferEnabled(env) && env.BILLING_TEST_ENABLED === 'true' && env.PLATFORM_TEAM_STAGING_ENABLED === 'true' &&
    env.REGIONAL_PREPAID_REVIEW_TEST_ENABLED === 'true' && env.REGIONAL_PREPAID_REVIEW_TEST_BRAND === brandId &&
    env.REGIONAL_PREPAID_RECONCILIATION_TEST_ENABLED === 'true' && testKeyPattern.test(env.RAZORPAY_KEY_ID || '');
}

async function rehearseRegionalRechargeCapture({ brandId, operatorId, quoteId }, { db, gateway, env = process.env }) {
  if (!isRegionalReconciliationTarget(brandId, env) || gateway?.keyId !== env.RAZORPAY_KEY_ID ||
      typeof operatorId !== 'string' || !/^user_[A-Za-z0-9]{1,195}$/.test(operatorId) ||
      typeof quoteId !== 'string' || !quoteIdPattern.test(quoteId)) {
    throw new Error('regional_reconciliation_unavailable');
  }

  const scope = { p_brand: brandId, p_operator: operatorId, p_quote: quoteId, p_test_key_id: gateway.keyId };
  async function readEvidence() {
    const { data, error } = await db.rpc('read_regional_prepaid_reconciliation_evidence', scope);
    if (error || !['ready', 'operator_unavailable', 'review_unavailable'].includes(data?.status)) {
      throw new Error('regional_reconciliation_unavailable');
    }
    return data;
  }

  const initial = await readEvidence();
  if (initial.status !== 'ready') return initial.status;
  const { quote, receipt } = initial.evidence || {};
  if (quote?.rechargeId !== quoteId || quote.workspaceId !== brandId ||
      !/^pay_[A-Za-z0-9]{1,80}$/.test(receipt?.providerPaymentId || '') ||
      !Number.isSafeInteger(receipt.paymentCreatedEpoch) || receipt.paymentCreatedEpoch <= 0) {
    throw new Error('regional_reconciliation_unavailable');
  }

  // This is the same provider read used by the posting service, with a signed
  // receipt identity check. Deliberately avoid the write RPC until it can fence
  // the current operator, owner and original merchant key under its order lock.
  await readRegionalPrepaidRechargeCapture({ workspaceId: brandId, quote, gateway, signedReceipt: receipt });

  const confirmed = await readEvidence();
  if (confirmed.status !== 'ready') return confirmed.status;
  return isDeepStrictEqual(confirmed.evidence, initial.evidence) ? 'capture_verified' : 'review_unavailable';
}

module.exports = { isRegionalReconciliationTarget, rehearseRegionalRechargeCapture };
