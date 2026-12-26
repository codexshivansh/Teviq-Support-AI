const { creditOfferEnabled, isScopedInrMandateTarget } = require('./creditBillingCatalog.service');
const { verifiedCreditFailureInvoice } = require('./subscriptionBilling.service');

const statusByEvent = Object.freeze({
  'subscription.pending': 'pending',
  'subscription.halted': 'halted',
  'subscription.activated': 'active',
  'subscription.resumed': 'active',
  'subscription.cancelled': 'cancelled',
  'subscription.paused': 'paused',
  'subscription.completed': 'completed',
  'subscription.expired': 'expired'
});

function isRegionalRenewalLifecycleEvent(event) {
  return typeof event === 'string' && Object.hasOwn(statusByEvent, event);
}

function readRegionalRenewalLifecycleEvent(event) {
  const subscription = event.payload?.subscription?.entity;
  if (!isRegionalRenewalLifecycleEvent(event.event) || subscription?.entity !== 'subscription' ||
      !/^sub_[A-Za-z0-9]{1,120}$/.test(subscription.id || '') || !/^plan_[A-Za-z0-9]+$/.test(subscription.plan_id || '') ||
      subscription.quantity !== 1 || subscription.status !== statusByEvent[event.event] ||
      !Number.isSafeInteger(subscription.start_at) || subscription.start_at <= 0 || subscription.start_at > 253402300799 ||
      !Number.isSafeInteger(event.created_at) || event.created_at <= 0 || event.created_at * 1000 > Date.now()) return null;
  return {
    p_subscription: subscription.id, p_plan: subscription.plan_id,
    p_first_debit: new Date(subscription.start_at * 1000).toISOString(), p_kind: event.event,
    p_status: subscription.status, p_at: new Date(event.created_at * 1000).toISOString()
  };
}

// The caller must supply a verified signed lifecycle receipt and server-owned
// reviewed mandate. The write RPC rechecks the latest paid cycle and authority.
async function recordRegionalRenewalEvidence({ brandId, mandate, signedReceipt }, { db, gateway, env = process.env }) {
  const scopedInr = isScopedInrMandateTarget(brandId, env) && mandate?.currency === 'INR' &&
    env.REGIONAL_SUBSCRIPTION_WEBHOOK_TEST_ACCOUNT === env.REGIONAL_INR_MANDATE_SETUP_TEST_ACCOUNT;
  if (!creditOfferEnabled(env) || (env.BILLING_TEST_ENABLED !== 'true' && !scopedInr) ||
      env.REGIONAL_RENEWAL_EVIDENCE_TEST_ENABLED !== 'true' || env.REGIONAL_RENEWAL_EVIDENCE_TEST_BRAND !== brandId ||
      typeof brandId !== 'string' || brandId === 'teviq' ||
      !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') || gateway?.keyId !== env.RAZORPAY_KEY_ID) {
    throw new Error('regional_renewal_evidence_unavailable');
  }
  const status = isRegionalRenewalLifecycleEvent(signedReceipt?.event) && statusByEvent[signedReceipt.event];
  if (!status || !/^[a-f0-9]{64}$/.test(signedReceipt.digest || '') ||
      !Number.isSafeInteger(signedReceipt.createdAt) || signedReceipt.createdAt <= 0 || signedReceipt.createdAt * 1000 > Date.now() ||
      !/^sub_[A-Za-z0-9]{1,120}$/.test(mandate?.providerSubscriptionId || '') ||
      signedReceipt.providerSubscriptionId !== mandate.providerSubscriptionId ||
      !/^plan_[A-Za-z0-9]+$/.test(mandate.providerPlanId || '') ||
      !['INR', 'USD'].includes(mandate.currency) || !Number.isSafeInteger(mandate.totalMinor) || mandate.totalMinor <= 0 ||
      !Number.isFinite(Date.parse(mandate.paidThrough)) || !Number.isFinite(Date.parse(mandate.firstDebitAt))) {
    throw new Error('regional_renewal_evidence_invalid');
  }
  const failure = status === 'pending' || status === 'halted';
  const [remote, history] = await Promise.all([
    gateway.get(mandate.providerSubscriptionId),
    failure ? gateway.invoices(mandate.providerSubscriptionId) : null
  ]);
  if (remote?.entity !== 'subscription' || remote.id !== mandate.providerSubscriptionId ||
      remote.plan_id !== mandate.providerPlanId || remote.quantity !== 1 || remote.status !== status ||
      !Number.isSafeInteger(remote.start_at) || remote.start_at * 1000 !== Date.parse(mandate.firstDebitAt) || remote.notes?.teviq_workspace_id !== brandId) {
    throw new Error('regional_renewal_evidence_invalid');
  }
  const invoiceId = failure && history?.complete === true && Array.isArray(history.items)
    ? verifiedCreditFailureInvoice({
      provider_subscription_id: mandate.providerSubscriptionId, paid_until: mandate.paidThrough,
      amount_paise: mandate.totalMinor, currency: mandate.currency
    }, history.items)
    : null;
  if (failure && !invoiceId) throw new Error('regional_renewal_evidence_invalid');

  const { data, error } = await db.rpc('record_verified_regional_renewal_observation', {
    p_brand: brandId, p_subscription: mandate.providerSubscriptionId, p_status: status,
    p_at: new Date(signedReceipt.createdAt * 1000).toISOString(), p_digest: signedReceipt.digest,
    p_invoice: invoiceId, p_currency: failure ? mandate.currency : null,
    p_total_minor: failure ? mandate.totalMinor : null, p_cycle_start: failure ? mandate.paidThrough : null
  });
  if (error || !['recorded','already_recorded','mandate_unavailable','renewal_evidence_mismatch','observation_conflict'].includes(data)) {
    throw new Error('regional_renewal_evidence_unconfirmed');
  }
  return data;
}

module.exports = { isRegionalRenewalLifecycleEvent, readRegionalRenewalLifecycleEvent, recordRegionalRenewalEvidence };
