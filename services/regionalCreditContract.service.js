const {
  buildRegionalCreditSubscriptionSnapshot,
  isRegionalCreditTestEnvironment
} = require('./creditBillingCatalog.service');

const reservationResults = new Set([
  'reserved',
  'already_reserved',
  'reviewed_market_unavailable',
  'billing_history_requires_review',
  'contract_terms_unavailable',
  'contract_terms_mismatch',
  'test_plan_unattested',
  'workspace_contract_conflict',
  'request_conflict'
]);

function isRegionalCreditContractTestTarget(brandId, env = process.env) {
  return env.NODE_ENV === 'staging' && env.REGIONAL_CREDIT_CONTRACT_TEST_ENABLED === 'true' &&
    typeof brandId === 'string' && brandId.length > 0 && brandId !== 'teviq' &&
    env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND === brandId;
}

// The caller must supply the authenticated actor and the authorized workspace.
// The reservation RPC repeats ownership, history and evidence checks under lock.
async function reserveOwnerRegionalCreditContract({ brandId, userId, requestId }, { db, gateway, env = process.env }) {
  if (!isRegionalCreditContractTestTarget(brandId, env) || !isRegionalCreditTestEnvironment(env, gateway)) {
    throw new Error('regional_credit_contract_unavailable');
  }
  if (typeof brandId !== 'string' || !/^[a-z0-9-]{1,200}$/.test(brandId) || brandId === 'teviq' ||
      typeof userId !== 'string' || !/^user_[A-Za-z0-9]{1,195}$/.test(userId) ||
      typeof requestId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId)) {
    throw new Error('invalid_regional_contract_request');
  }

  const owner = { p_brand: brandId, p_actor: userId };
  const market = await db.rpc('resolve_reviewed_workspace_billing_market', owner);
  if (market.error) throw new Error('regional_credit_contract_unavailable');
  if (market.data === null) return 'reviewed_market_unavailable';

  let mappings;
  try {
    mappings = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS || '{}');
  } catch {
    throw new Error('credit_plan_not_configured');
  }
  const snapshot = await buildRegionalCreditSubscriptionSnapshot({
    marketProjection: market.data, gateway, mappings, env
  });

  const reservation = await db.rpc('reserve_reviewed_regional_credit_contract', {
    ...owner, p_request_id: requestId, p_snapshot: snapshot
  });
  if (reservation.error || !reservationResults.has(reservation.data)) {
    throw new Error('regional_credit_contract_unavailable');
  }
  return reservation.data;
}

module.exports = { isRegionalCreditContractTestTarget, reserveOwnerRegionalCreditContract };
