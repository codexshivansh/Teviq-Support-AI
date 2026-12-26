const { isIndiaQaContractPreparation, verifyRegionalCreditProviderPlan } = require('./creditBillingCatalog.service');
const { assertCurrentBillingOwner } = require('./subscriptionOwnerRead.service');

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const subscriptionId = /^sub_[A-Za-z0-9]{1,120}$/;
const hour = 3600;

function isScopedInrMandateTarget(brandId, env = process.env) {
  return isIndiaQaContractPreparation(env) && brandId === env.REGIONAL_CREDIT_CONTRACT_TEST_BRAND &&
    /^acc_[A-Za-z0-9]{1,80}$/.test(env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT || '') &&
    /^rzp_test_[A-Za-z0-9]{1,80}$/.test(env.RAZORPAY_KEY_ID || '') && Boolean(env.RAZORPAY_KEY_SECRET);
}

function isInrMandateSetupEnabled(brandId, env = process.env) {
  return isScopedInrMandateTarget(brandId, env) &&
    env.REGIONAL_MANDATE_CONSENT_TEST_ENABLED === 'true' && env.REGIONAL_INR_MANDATE_SETUP_TEST_ENABLED === 'true';
}

async function setupInrMandate({ brandId, userId, requestId, reviewId }, { db, gateway, env = process.env, now = Date.now }) {
  if (!isInrMandateSetupEnabled(brandId, env) || gateway.keyId !== env.RAZORPAY_KEY_ID) {
    return { status: 'setup_unavailable' };
  }
  if (!uuid.test(requestId || '') || !uuid.test(reviewId || '')) return { status: 'invalid_request' };

  const owner = { brandId, userId };
  await assertCurrentBillingOwner(db, owner);
  const mappings = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS || '{}');
  const { providerPlanId } = await verifyRegionalCreditProviderPlan(gateway, mappings, 'india');
  const args = {
    p_brand: brandId, p_actor: userId, p_request: requestId, p_consent_review: reviewId,
    p_test_account: env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT, p_test_key: gateway.keyId
  };
  const claim = await db.rpc('claim_inr_mandate_setup', args);
  if (claim.error) throw new Error('regional_mandate_setup_unconfirmed');
  const { status, setup } = claim.data || {};
  if (status !== 'claimed' && status !== 'recover_only') return { status: 'setup_unavailable' };

  const setupAt = Date.parse(setup?.setupAt) / 1000;
  const startAt = Date.parse(setup?.firstDebitAt) / 1000;
  const expireBy = Date.parse(setup?.authorizationBefore) / 1000;
  if (setup?.requestId !== requestId || setup.evidence?.ownerId !== userId ||
      setup.evidence?.contractTerms?.providerPlanId !== providerPlanId ||
      setup.evidence?.providerTestAccountId !== args.p_test_account ||
      setup.evidence?.providerTestKeyId !== gateway.keyId ||
      !Number.isSafeInteger(setupAt) || startAt !== setupAt + 72 * hour || expireBy !== setupAt + 6 * hour ||
      !(Date.parse(setup.dispatchBefore) > now())) return { status: 'setup_unconfirmed' };

  const matchesSchedule = remote => remote?.entity === 'subscription' && subscriptionId.test(remote.id || '') &&
    remote.plan_id === providerPlanId && remote.quantity === 1 && remote.paid_count === 0 &&
    remote.status === 'created' && remote.has_scheduled_changes === false &&
    remote.notes?.teviq_workspace_id === brandId && remote.notes?.teviq_mandate_setup_request_id === requestId &&
    remote.created_at === setupAt && remote.start_at === startAt && remote.expire_by === expireBy;

  await assertCurrentBillingOwner(db, owner);
  let remote;
  if (status === 'claimed') {
    // A transport failure leaves this claim recover-only. Never send another create.
    remote = await gateway.createInrMandateSetup({ providerPlanId, brandId, requestId, startAt, expireBy });
  } else {
    if (!subscriptionId.test(setup.providerSubscriptionId || '')) return { status: 'setup_unconfirmed' };
    remote = await gateway.get(setup.providerSubscriptionId);
    if (remote?.id !== setup.providerSubscriptionId) return { status: 'setup_unconfirmed' };
  }
  if (!matchesSchedule(remote)) return { status: 'setup_unconfirmed' };

  const binding = await db.rpc('bind_inr_mandate_setup_subscription', {
    ...args, p_subscription: remote.id, p_provider_created_at: setup.setupAt,
    p_provider_expire_by: setup.authorizationBefore, p_provider_start_at: setup.firstDebitAt
  });
  if (binding.error || binding.data !== 'bound') return { status: 'setup_unconfirmed' };
  if (status === 'claimed') {
    const verified = await gateway.get(remote.id);
    if (verified?.id !== remote.id || !matchesSchedule(verified)) return { status: 'setup_unconfirmed' };
  }
  if (!(Date.parse(setup.dispatchBefore) > now())) return { status: 'setup_unconfirmed' };
  await assertCurrentBillingOwner(db, owner);
  return { status: 'ready', subscriptionId: remote.id, publicKeyId: gateway.keyId,
    authorizationBefore: setup.authorizationBefore, firstDebitAt: setup.firstDebitAt };
}

module.exports = { isScopedInrMandateTarget, isInrMandateSetupEnabled, setupInrMandate };
