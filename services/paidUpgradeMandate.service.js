const billing = require('./subscriptionBilling.service');
const { plans } = require('./billingCatalog.service');

const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]+$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRE_AUTHORIZATION_STATES = new Set(['created', 'expired', 'cancelled']);

function mandateTerms(quote, intent) {
  const periodEnd = Date.parse(quote.period_end);
  const expiry = Date.parse(quote.expires_at);
  const startAt = periodEnd / 1000;
  const expireBy = Math.floor(expiry / 1000);
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(expireBy) || startAt <= expireBy) {
    throw new Error('paid_upgrade_mandate_terms_invalid');
  }
  return {
    quoteId: quote.id,
    subscriptionId: quote.subscription_id,
    providerPlanId: intent.target_provider_plan_id,
    startAt,
    expireBy
  };
}

function requireMandateEvidence(remote, mandateId, terms, predecessorId) {
  if (!remote || remote.id !== mandateId || mandateId === predecessorId ||
      remote.plan_id !== terms.providerPlanId || remote.quantity !== 1 || remote.paid_count !== 0 ||
      remote.start_at !== terms.startAt || remote.expire_by !== terms.expireBy ||
      !Number.isSafeInteger(remote.created_at) || remote.created_at <= 0 ||
      !PRE_AUTHORIZATION_STATES.has(remote.status) ||
      remote.notes?.teviq_upgrade_quote_id !== terms.quoteId ||
      remote.notes?.teviq_subscription_id !== terms.subscriptionId) {
    throw new Error('paid_upgrade_mandate_evidence_mismatch');
  }
}

// This internal service remains dormant until the staging checkout, capture,
// cancellation and authorization recovery paths are integrated.
async function prepare({ brandId, userId, quoteId }, deps) {
  if (process.env.NODE_ENV !== 'staging' || process.env.BILLING_TEST_PAID_UPGRADE_ENABLED !== 'true' ||
      !billing.enabled()) throw new Error('paid_upgrade_unavailable');
  if (!UUID.test(quoteId || '')) throw new Error('invalid_upgrade_quote');
  const { db, gateway } = deps || billing.dependencies();
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId || '')) throw new Error('test_credentials_required');

  const subscription = await billing.result(db.from('billing_subscriptions').select('id')
    .eq('brand_id', brandId).eq('owner_user_id', userId).single());
  const quote = await billing.result(db.from('billing_paid_upgrade_quotes').select('*')
    .eq('id', quoteId).eq('subscription_id', subscription.id).eq('owner_user_id', userId).single());
  const readIntent = () => billing.result(db.from('billing_paid_upgrade_intents').select('*')
    .eq('quote_id', quote.id).eq('subscription_id', subscription.id).single());
  const intent = await readIntent();
  if (intent.closed_unstarted_at) throw new Error('paid_upgrade_intent_closed');
  if (intent.provider_subscription_id) return intent;

  const terms = mandateTerms(quote, intent);
  let candidate;
  if (!intent.provider_create_claimed_at) {
    if (terms.expireBy <= Math.floor(Date.now() / 1000)) throw new Error('paid_upgrade_quote_stale');
    const plan = plans.find(p => p.id === quote.target_plan_version);
    if (!plan || plan.amount_paise !== quote.target_amount_paise || plan.currency !== quote.currency ||
        await billing.verifiedProviderPlan(plan, gateway) !== terms.providerPlanId) {
      throw new Error('paid_upgrade_catalog_changed');
    }
    const claim = await billing.result(db.rpc('claim_paid_upgrade_mandate_creation', {
      p_quote: quote.id, p_brand: brandId, p_owner: userId
    }));
    if (claim === 'claimed') {
      candidate = await gateway.createPaidUpgradeMandate(terms);
    } else if (claim !== 'already_claimed') {
      throw new Error('paid_upgrade_intent_closed');
    }
  }
  // A missing list result never permits a repeated POST. It may reflect
  // provider replication lag or a crash before the original dispatch.
  if (!candidate) {
    const current = await readIntent();
    if (current.provider_subscription_id) return current;
    candidate = await gateway.recoverPaidUpgradeMandate(quote.id);
    if (!candidate) throw new Error('paid_upgrade_mandate_recovery_pending');
  }
  if (!SUBSCRIPTION_ID.test(candidate.id || '')) throw new Error('paid_upgrade_mandate_evidence_mismatch');
  const remote = await gateway.get(candidate.id);
  requireMandateEvidence(remote, candidate.id, terms, quote.provider_subscription_id);
  return billing.result(db.rpc('bind_paid_upgrade_mandate', {
    p_quote: quote.id, p_brand: brandId, p_owner: userId, p_provider_subscription: remote.id,
    p_target_provider_plan: remote.plan_id, p_provider_start: new Date(remote.start_at * 1000).toISOString(),
    p_provider_expires: new Date(remote.expire_by * 1000).toISOString(),
    p_provider_created: new Date(remote.created_at * 1000).toISOString(),
    p_quantity: remote.quantity, p_paid_count: remote.paid_count, p_provider_status: remote.status
  }));
}

module.exports = { prepare };
