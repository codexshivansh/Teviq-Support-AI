const billing = require('./subscriptionBilling.service');
const { plans } = require('./billingCatalog.service');

const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]+$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRE_AUTHORIZATION_STATES = new Set(['created', 'expired', 'cancelled']);
const MAX_TEST_AUTHORIZATION_PAISE = 500;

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

function requireMandateEvidence(remote, mandateId, terms, predecessorId, allowedStates) {
  if (!remote || remote.id !== mandateId || mandateId === predecessorId ||
      remote.plan_id !== terms.providerPlanId || remote.quantity !== 1 || remote.paid_count !== 0 ||
      remote.start_at !== terms.startAt || remote.expire_by !== terms.expireBy ||
      !Number.isSafeInteger(remote.created_at) || remote.created_at <= 0 ||
      !allowedStates.has(remote.status) ||
      remote.notes?.teviq_upgrade_quote_id !== terms.quoteId ||
      remote.notes?.teviq_subscription_id !== terms.subscriptionId) {
    throw new Error('paid_upgrade_mandate_evidence_mismatch');
  }
}

// This internal service remains dormant until the staging checkout, capture,
// cancellation and authorization recovery paths are integrated.
async function loadUpgrade({ brandId, userId, quoteId }, deps) {
  if (process.env.NODE_ENV !== 'staging' || process.env.BILLING_TEST_PAID_UPGRADE_ENABLED !== 'true' ||
      !billing.enabled()) throw new Error('paid_upgrade_unavailable');
  if (!UUID.test(quoteId || '')) throw new Error('invalid_upgrade_quote');
  const { db, gateway } = deps || billing.dependencies();
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId || '')) throw new Error('test_credentials_required');

  const subscription = await billing.result(db.from('billing_subscriptions').select('*')
    .eq('brand_id', brandId).eq('owner_user_id', userId).single());
  const quote = await billing.result(db.from('billing_paid_upgrade_quotes').select('*')
    .eq('id', quoteId).eq('subscription_id', subscription.id).eq('owner_user_id', userId).single());
  const readIntent = () => billing.result(db.from('billing_paid_upgrade_intents').select('*')
    .eq('quote_id', quote.id).eq('subscription_id', subscription.id).single());
  return { db, gateway, subscription, quote, readIntent };
}

async function prepare(owner, deps) {
  const { brandId, userId } = owner;
  const { db, gateway, quote, readIntent } = await loadUpgrade(owner, deps);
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
  requireMandateEvidence(remote, candidate.id, terms, quote.provider_subscription_id, PRE_AUTHORIZATION_STATES);
  return billing.result(db.rpc('bind_paid_upgrade_mandate', {
    p_quote: quote.id, p_brand: brandId, p_owner: userId, p_provider_subscription: remote.id,
    p_target_provider_plan: remote.plan_id, p_provider_start: new Date(remote.start_at * 1000).toISOString(),
    p_provider_expires: new Date(remote.expire_by * 1000).toISOString(),
    p_provider_created: new Date(remote.created_at * 1000).toISOString(),
    p_quantity: remote.quantity, p_paid_count: remote.paid_count, p_provider_status: remote.status
  }));
}

async function readPredecessorEvidence({ db, gateway, subscription, quote }) {
  if (subscription.provider_subscription_id !== quote.provider_subscription_id ||
      subscription.plan_version !== quote.current_plan_version ||
      subscription.amount_paise !== quote.current_amount_paise || subscription.currency !== quote.currency ||
      Date.parse(subscription.paid_until) !== Date.parse(quote.period_end)) {
    throw new Error('paid_upgrade_predecessor_changed');
  }
  const [remote, history, source] = await Promise.all([
    gateway.get(quote.provider_subscription_id), gateway.invoices(quote.provider_subscription_id),
    billing.result(db.from('billing_subscription_payments').select('invoice_id')
      .eq('subscription_id', subscription.id).eq('payment_id', quote.source_payment_id).single())
  ]);
  const periodStart = Date.parse(quote.period_start) / 1000;
  const periodEnd = Date.parse(quote.period_end) / 1000;
  if (remote.id !== quote.provider_subscription_id || remote.plan_id !== subscription.provider_plan_id ||
      remote.start_at * 1000 !== Date.parse(subscription.provider_start_at) ||
      remote.quantity !== 1 || !Number.isSafeInteger(remote.paid_count) || remote.paid_count < 1 ||
      remote.current_start !== periodStart || remote.current_end !== periodEnd ||
      !((remote.status === 'active' && remote.charge_at === periodEnd) ||
        (remote.status === 'paused' && remote.charge_at === null)) ||
      history.complete !== true || !Array.isArray(history.items) ||
      history.items.some(invoice => billing.renewalInvoiceUnresolved(invoice, quote.current_amount_paise) ||
        (invoice.status === 'paid' && Number.isSafeInteger(invoice.billing_start) && invoice.billing_start >= periodEnd))) {
    throw new Error('paid_upgrade_predecessor_evidence_mismatch');
  }
  const invoice = history.items.find(item => item.id === source.invoice_id);
  if (!invoice || invoice.payment_id !== quote.source_payment_id || invoice.amount_paid !== quote.current_amount_paise ||
      invoice.amount_due !== 0) throw new Error('paid_upgrade_predecessor_evidence_mismatch');
  const payment = await gateway.payment(invoice.payment_id);
  const verified = billing.verifyInvoice(subscription, invoice, payment);
  if (Date.parse(verified.p_start) !== Date.parse(quote.period_start) ||
      Date.parse(verified.p_end) !== Date.parse(quote.period_end)) throw new Error('paid_upgrade_predecessor_evidence_mismatch');
  return remote;
}

async function preparePredecessorHold(owner, deps) {
  const context = await loadUpgrade(owner, deps);
  const { db, gateway, quote, readIntent } = context;
  const intent = await readIntent();
  if (!intent.provider_bound_at || intent.closed_unstarted_at) throw new Error('paid_upgrade_mandate_not_bound');
  let predecessor = await readPredecessorEvidence(context);
  if (predecessor.status === 'active') {
    const claim = await billing.result(db.rpc('claim_paid_upgrade_predecessor_pause', {
      p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId
    }));
    if (claim !== 'claimed') throw new Error('paid_upgrade_predecessor_pause_pending');
    await gateway.pauseSubscription(predecessor.id);
    predecessor = await readPredecessorEvidence(context);
  } else if (!intent.predecessor_pause_claimed_at) {
    throw new Error('paid_upgrade_predecessor_pause_unowned');
  }
  if (predecessor.status !== 'paused' || predecessor.charge_at !== null) {
    throw new Error('paid_upgrade_predecessor_pause_pending');
  }
  return billing.result(db.rpc('record_paid_upgrade_predecessor_pause', {
    p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId, p_provider: predecessor.id,
    p_provider_plan: predecessor.plan_id, p_status: predecessor.status, p_next_charge: null,
    p_period_start: new Date(predecessor.current_start * 1000).toISOString(),
    p_period_end: new Date(predecessor.current_end * 1000).toISOString(), p_source_payment: quote.source_payment_id
  }));
}

const PRE_CAPTURE_STATES = new Set(['created', 'authenticated', 'expired', 'cancelled']);

async function verifyAuthorizationHistory(gateway, mandateId, currency) {
  const history = await gateway.invoices(mandateId);
  if (history.complete !== true || !Array.isArray(history.items)) {
    throw new Error('paid_upgrade_authorization_history_incomplete');
  }
  // Test Mode can omit the nominal authorization invoice entirely. A visible
  // invoice is acceptable only when it is an independently matched, nominal
  // authorization attempt with no service period or unresolved payment.
  let matchedNominalPayment = false;
  for (const invoice of history.items) {
    if (invoice.subscription_id !== mandateId || invoice.currency !== currency ||
        !Number.isSafeInteger(invoice.amount) || invoice.amount <= 0 || invoice.amount > MAX_TEST_AUTHORIZATION_PAISE ||
        invoice.billing_start != null || invoice.billing_end != null) {
      throw new Error('paid_upgrade_unexpected_mandate_invoice');
    }
    if (['expired', 'cancelled'].includes(invoice.status) && invoice.amount_paid === 0 && !invoice.payment_id) continue;
    if (matchedNominalPayment || invoice.status !== 'paid' || invoice.amount_paid !== invoice.amount || invoice.amount_due !== 0 ||
        !/^pay_[A-Za-z0-9]+$/.test(invoice.payment_id || '') ||
        !/^order_[A-Za-z0-9]+$/.test(invoice.order_id || '')) {
      throw new Error('paid_upgrade_unexpected_mandate_invoice');
    }
    const payment = await gateway.payment(invoice.payment_id);
    if (payment.id !== invoice.payment_id || payment.order_id !== invoice.order_id ||
        payment.amount !== invoice.amount || payment.currency !== currency ||
        !((payment.status === 'captured' && payment.amount_refunded === 0) ||
          (payment.status === 'refunded' && payment.amount_refunded === invoice.amount))) {
      throw new Error('paid_upgrade_unexpected_authorization_payment');
    }
    matchedNominalPayment = true;
  }
}

async function verifyAuthorization(owner, deps) {
  const { brandId, userId } = owner;
  const context = await loadUpgrade(owner, deps);
  const { db, gateway, quote, readIntent } = context;
  const intent = await readIntent();
  if (intent.closed_unstarted_at || !SUBSCRIPTION_ID.test(intent.provider_subscription_id || '')) {
    throw new Error('paid_upgrade_mandate_not_bound');
  }
  const terms = mandateTerms(quote, intent);
  const remote = await gateway.get(intent.provider_subscription_id);
  requireMandateEvidence(remote, intent.provider_subscription_id, terms, quote.provider_subscription_id, PRE_CAPTURE_STATES);
  if (remote.status !== 'authenticated') return { status: remote.status, authorization: null };
  if (remote.charge_at !== terms.startAt || remote.current_start !== null || remote.current_end !== null ||
      remote.created_at * 1000 !== Date.parse(intent.provider_created_at)) {
    throw new Error('paid_upgrade_authorization_evidence_mismatch');
  }
  if (!intent.predecessor_pause_verified_at || (await readPredecessorEvidence(context)).status !== 'paused') {
    throw new Error('paid_upgrade_predecessor_hold_required');
  }
  await verifyAuthorizationHistory(gateway, remote.id, quote.currency);
  const authorization = await billing.result(db.rpc('record_paid_upgrade_mandate_authorization', {
    p_quote: quote.id, p_brand: brandId, p_owner: userId, p_provider_subscription: remote.id,
    p_target_provider_plan: remote.plan_id, p_provider_start: new Date(remote.start_at * 1000).toISOString(),
    p_provider_charge_at: new Date(remote.charge_at * 1000).toISOString(),
    p_provider_expires: new Date(remote.expire_by * 1000).toISOString(),
    p_provider_created: new Date(remote.created_at * 1000).toISOString(),
    p_provider_status: remote.status, p_paid_count: remote.paid_count
  }));
  return { status: 'authenticated', authorization };
}

module.exports = { prepare, preparePredecessorHold, verifyAuthorization };
