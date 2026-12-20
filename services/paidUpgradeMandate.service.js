const billing = require('./subscriptionBilling.service');
const { plans } = require('./billingCatalog.service');

const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]+$/;
const PAYMENT_LINK_ID = /^plink_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const PRE_AUTHORIZATION_STATES = new Set(['created', 'expired', 'cancelled']);
const CLOSED_STATES = new Set(['expired', 'cancelled']);
const STAGING_SUPABASE = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const MAX_TEST_AUTHORIZATION_PAISE = 500;
const iso = seconds => new Date(seconds * 1000).toISOString();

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

function prorationTerms(quote, intent) {
  return {
    quoteId: quote.id,
    subscriptionId: quote.subscription_id,
    reference: `tu_${quote.id.replaceAll('-', '').toLowerCase()}`,
    amount: quote.total_paise,
    currency: quote.currency,
    expiresAt: Date.parse(intent.proration_expires_at) / 1000
  };
}

function requireProrationLink(link, id, terms, intent) {
  if (!link || link.id !== id || !PAYMENT_LINK_ID.test(id || '') || link.reference_id !== terms.reference ||
      link.amount !== terms.amount || link.currency !== terms.currency || link.expire_by !== terms.expiresAt ||
      link.accept_partial !== false || link.notify?.sms !== false || link.notify?.email !== false ||
      link.notify?.whatsapp === true || link.reminder_enable !== false ||
      !Number.isSafeInteger(link.created_at) || link.created_at < Math.floor(Date.parse(intent.proration_claimed_at) / 1000) ||
      link.created_at >= terms.expiresAt ||
      (intent.proration_provider_created_at && link.created_at * 1000 !== Date.parse(intent.proration_provider_created_at)) ||
      link.notes?.teviq_upgrade_quote_id !== terms.quoteId ||
      link.notes?.teviq_subscription_id !== terms.subscriptionId) {
    throw new Error('paid_upgrade_payment_link_mismatch');
  }
  return link;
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

function enabled() {
  return process.env.NODE_ENV === 'staging' && process.env.BILLING_TEST_PAID_UPGRADE_ENABLED === 'true' && billing.enabled();
}

function providerEvidenceEnabled(env = process.env) {
  return env.NODE_ENV === 'staging' && env.BILLING_TEST_ENABLED === 'true' &&
    env.AI_TRIAL_METERING_ENABLED === 'true' && env.SUPABASE_URL?.replace(/\/$/, '') === STAGING_SUPABASE &&
    Boolean(env.SUPABASE_SERVICE_ROLE_KEY) && /^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '') &&
    Boolean(env.RAZORPAY_KEY_SECRET);
}

function loadUpgrade(owner, deps, subscriptionId) {
  if (!enabled()) throw new Error('paid_upgrade_unavailable');
  return readUpgrade(owner, deps, { subscriptionId });
}

function loadUpgradeEvidence({ quoteId, subscriptionId }, deps) {
  if (!providerEvidenceEnabled()) throw new Error('paid_upgrade_unavailable');
  if (!subscriptionId) throw new Error('paid_upgrade_provider_binding_required');
  return readUpgrade({ quoteId }, deps, { subscriptionId });
}

async function readUpgrade({ brandId, userId, quoteId }, deps, { subscriptionId }) {
  if (!UUID.test(quoteId || '')) throw new Error('invalid_upgrade_quote');
  const { db, gateway } = deps || billing.dependencies();
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(gateway.keyId || '')) throw new Error('test_credentials_required');

  const readSubscription = () => {
    const query = db.from('billing_subscriptions').select('*');
    return billing.result((subscriptionId ? query.eq('id', subscriptionId)
      : query.eq('brand_id', brandId).eq('owner_user_id', userId)).single());
  };
  const subscription = await readSubscription();
  const quote = await billing.result(db.from('billing_paid_upgrade_quotes').select('*')
    .eq('id', quoteId).eq('subscription_id', subscription.id)
    .eq('owner_user_id', subscriptionId ? subscription.owner_user_id : userId).single());
  const readIntent = () => billing.result(db.from('billing_paid_upgrade_intents').select('*')
    .eq('quote_id', quote.id).eq('subscription_id', subscription.id).single());
  return { db, gateway, subscription, quote, readIntent, readSubscription };
}

async function prepare(owner, deps) {
  const context = await loadUpgrade(owner, deps);
  const { db, gateway, quote, readIntent } = context;
  const intent = await readIntent();
  if (intent.closed_unstarted_at || intent.abort_requested_at) throw new Error('paid_upgrade_intent_closed');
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
      p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId
    }));
    if (claim === 'claimed') {
      candidate = await gateway.createPaidUpgradeMandate(terms);
    } else if (claim !== 'already_claimed') {
      throw new Error('paid_upgrade_intent_closed');
    }
  }
  return bindCandidate(owner, context, intent, candidate);
}

async function bindCandidate(owner, { db, gateway, quote, readIntent }, intent, candidate) {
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
  requireMandateEvidence(remote, candidate.id, mandateTerms(quote, intent), quote.provider_subscription_id, PRE_AUTHORIZATION_STATES);
  return billing.result(db.rpc('bind_paid_upgrade_mandate', {
    p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId, p_provider_subscription: remote.id,
    p_target_provider_plan: remote.plan_id, p_provider_start: iso(remote.start_at),
    p_provider_expires: iso(remote.expire_by), p_provider_created: iso(remote.created_at),
    p_quantity: remote.quantity, p_paid_count: remote.paid_count, p_provider_status: remote.status
  }));
}

async function readPredecessorEvidence({ db, gateway, subscription, quote }, { allowRetired = false } = {}) {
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
        (remote.charge_at === null && (remote.status === 'paused' || (allowRetired && remote.status === 'cancelled')))) ||
      history.complete !== true || !Array.isArray(history.items) ||
      history.items.some(invoice => billing.renewalInvoiceUnresolved(invoice, quote.current_amount_paise) ||
        (invoice.status === 'paid' && Number.isSafeInteger(invoice.billing_start) && invoice.billing_start >= periodEnd) ||
        (invoice.id !== source.invoice_id && billing.isRecurringPaidInvoice(invoice, quote.current_amount_paise) &&
          (!Number.isSafeInteger(invoice.billing_end) || invoice.billing_end > periodStart)))) {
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
  if (intent.abort_requested_at) throw new Error('paid_upgrade_intent_closed');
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
  return recordPredecessorPause(owner, context, predecessor);
}

function recordPredecessorPause(owner, { db, quote }, predecessor) {
  return billing.result(db.rpc('record_paid_upgrade_predecessor_pause', {
    p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId, p_provider: predecessor.id,
    p_provider_plan: predecessor.plan_id, p_status: predecessor.status, p_next_charge: null,
    p_period_start: iso(predecessor.current_start),
    p_period_end: iso(predecessor.current_end), p_source_payment: quote.source_payment_id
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
  return readAndRecordAuthorization(owner, await loadUpgrade(owner, deps));
}

async function verifyProviderAuthorization({ subscriptionId, quoteId, providerId }, deps) {
  if (!subscriptionId || !SUBSCRIPTION_ID.test(providerId || '')) throw new Error('paid_upgrade_provider_binding_required');
  const context = await loadUpgradeEvidence({ quoteId, subscriptionId }, deps);
  return readAndRecordAuthorization({
    brandId: context.subscription.brand_id, userId: context.quote.owner_user_id
  }, context, providerId);
}

async function readBoundMandate({ gateway, quote }, intent) {
  if (!SUBSCRIPTION_ID.test(intent.provider_subscription_id || '')) throw new Error('paid_upgrade_mandate_not_bound');
  const remote = await gateway.get(intent.provider_subscription_id);
  requireMandateEvidence(remote, intent.provider_subscription_id, mandateTerms(quote, intent),
    quote.provider_subscription_id, PRE_CAPTURE_STATES);
  return remote;
}

async function requireAuthorizedMandate({ gateway, quote }, intent, remote) {
  if (remote.status !== 'authenticated' || remote.charge_at !== Date.parse(quote.period_end) / 1000 ||
      remote.current_start !== null || remote.current_end !== null ||
      remote.created_at * 1000 !== Date.parse(intent.provider_created_at)) {
    throw new Error('paid_upgrade_authorization_evidence_mismatch');
  }
  await verifyAuthorizationHistory(gateway, remote.id, quote.currency);
  return remote;
}

async function readAndRecordAuthorization(owner, context, expectedProviderId) {
  const { brandId, userId } = owner;
  const { db, quote, readIntent } = context;
  const intent = await readIntent();
  if (expectedProviderId && intent.provider_subscription_id !== expectedProviderId) {
    throw new Error('paid_upgrade_mandate_evidence_mismatch');
  }
  if (intent.abort_requested_at) throw new Error('paid_upgrade_intent_closed');
  if (intent.closed_unstarted_at || !SUBSCRIPTION_ID.test(intent.provider_subscription_id || '')) {
    throw new Error('paid_upgrade_mandate_not_bound');
  }
  const remote = await readBoundMandate(context, intent);
  if (remote.status !== 'authenticated') return { status: remote.status, authorization: null };
  await requireAuthorizedMandate(context, intent, remote);
  if (!intent.predecessor_pause_verified_at || (await readPredecessorEvidence(context)).status !== 'paused') {
    throw new Error('paid_upgrade_predecessor_hold_required');
  }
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

async function bindProrationLink(context, identity, intent, candidate) {
  const { db, gateway, quote, readIntent } = context;
  if (intent.proration_link_id) return intent;
  const terms = prorationTerms(quote, intent);
  if (!candidate) {
    const latest = await readIntent();
    if (latest.proration_link_id) return latest;
    candidate = await gateway.recoverPaidUpgradePaymentLink(terms.reference);
    if (!candidate) throw new Error('paid_upgrade_payment_link_recovery_pending');
  }
  if (!PAYMENT_LINK_ID.test(candidate.id || '')) throw new Error('paid_upgrade_payment_link_mismatch');
  const link = requireProrationLink(await gateway.paymentLink(candidate.id), candidate.id, terms, intent);
  return billing.result(db.rpc('bind_paid_upgrade_proration', {
    ...identity, p_link: link.id, p_reference: link.reference_id, p_amount: link.amount, p_currency: link.currency,
    p_expires: iso(link.expire_by), p_created: iso(link.created_at)
  }));
}

async function prepareProration(owner, { consent, totalPaise, currency }, deps) {
  const context = await loadUpgrade(owner, deps);
  const { db, gateway, quote, readIntent } = context;
  const identity = { p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId };
  let intent = await readIntent();
  if (!intent.proration_claimed_at) {
    const authorization = await readAndRecordAuthorization(owner, context);
    if (!authorization.authorization) throw new Error('paid_upgrade_authorization_required');
  }
  const claim = await billing.result(db.rpc('claim_paid_upgrade_proration', {
    ...identity, p_consent: consent, p_total: totalPaise, p_currency: currency
  }));
  intent = claim.intent;
  let candidate;
  if (claim.claimed) candidate = await gateway.createPaidUpgradePaymentLink(prorationTerms(quote, intent));
  return bindProrationLink(context, identity, intent, candidate);
}

function checkoutClosed(quote, intent, current) {
  return intent.applied_at || intent.closed_unstarted_at || intent.closed_aborted_at ||
    intent.abort_requested_at || intent.recovery_review_at || intent.paid_handoff_hold_at ||
    intent.proration_partial_review_at || intent.proration_financial_review_at || intent.proration_outcome ||
    current.cancel_requested_at || current.cancelled_at || current.review_required ||
    current.renewal_charge_review_required || current.subscription_refund_review_required ||
    current.provider_subscription_id !== quote.provider_subscription_id;
}

async function authorizationSession(owner, deps) {
  const context = await loadUpgrade(owner, deps);
  const { gateway, quote, subscription, readIntent, readSubscription } = context;
  const intent = await readIntent();
  if (checkoutClosed(quote, intent, subscription) || !intent.predecessor_pause_verified_at ||
      intent.mandate_authorization_verified_at || Date.parse(quote.expires_at) <= Date.now()) return null;
  const remote = await readBoundMandate(context, intent);
  // Read both local records after the provider responds. Cancellation or a
  // financial review can arrive while the provider request is in flight.
  const [latest, current] = await Promise.all([readIntent(), readSubscription()]);
  if (remote.status !== 'created' || checkoutClosed(quote, latest, current) ||
      latest.provider_subscription_id !== remote.id || latest.mandate_authorization_verified_at ||
      Date.parse(quote.expires_at) <= Date.now()) return null;
  return { keyId: gateway.keyId, providerSubscriptionId: remote.id };
}

async function prorationCheckoutUrl(owner, deps) {
  const context = await loadUpgrade(owner, deps);
  const { gateway, quote, subscription, readIntent, readSubscription } = context;
  const intent = await readIntent();
  if (!intent.proration_link_id || checkoutClosed(quote, intent, subscription) ||
      Date.parse(intent.proration_expires_at) <= Date.now()) return null;
  const id = intent.proration_link_id;
  const link = requireProrationLink(await gateway.paymentLink(id), id, prorationTerms(quote, intent), intent);
  const [latest, current] = await Promise.all([readIntent(), readSubscription()]);
  if (checkoutClosed(quote, latest, current) || latest.proration_link_id !== id ||
      link.status !== 'created' || link.amount_paid !== 0 || link.expire_by * 1000 <= Date.now()) return null;
  const url = new URL(link.short_url);
  if (url.origin !== 'https://rzp.io' || !/^\/(?:i|rzp)\/[A-Za-z0-9]+$/.test(url.pathname) ||
      url.username || url.password || url.search || url.hash) throw new Error('paid_upgrade_checkout_url_mismatch');
  return url.href;
}

function capturedAllocation(quote, link) {
  const allocation = Array.isArray(link.payments) && link.payments.length === 1 ? link.payments[0] : null;
  if (link.status !== 'paid' || link.amount_paid !== quote.total_paise ||
      !ORDER_ID.test(link.order_id || '') || !allocation ||
      (allocation.plink_id != null && allocation.plink_id !== link.id) || allocation.amount !== quote.total_paise ||
      allocation.status !== 'captured' || !PAYMENT_ID.test(allocation.payment_id || '') ||
      !Number.isSafeInteger(allocation.created_at) || allocation.created_at < link.created_at ||
      !Number.isSafeInteger(link.updated_at) || link.updated_at < allocation.created_at) {
    throw new Error('paid_upgrade_proration_capture_unverified');
  }
  return allocation;
}

function requireCapturedProrationPayment(quote, link, allocation, payment) {
  const validStatus = (payment?.status === 'captured' && payment.captured === true) ||
    (payment?.status === 'refunded' && payment.amount_refunded > 0);
  if (payment?.id !== allocation.payment_id || payment.order_id !== link.order_id ||
      !Number.isSafeInteger(payment.created_at) || payment.created_at < link.created_at ||
      payment.created_at > link.updated_at ||
      payment.amount !== quote.total_paise || payment.currency !== quote.currency ||
      !validStatus ||
      !Number.isSafeInteger(payment.amount_refunded) || payment.amount_refunded < 0 ||
      payment.amount_refunded > payment.amount) {
    throw new Error('paid_upgrade_proration_capture_unverified');
  }
}

async function captureProration(context, identity, link) {
  const { db, gateway, quote } = context;
  const allocation = capturedAllocation(quote, link);
  const payment = await gateway.payment(allocation.payment_id);
  requireCapturedProrationPayment(quote, link, allocation, payment);
  if (payment.amount_refunded > 0) {
    return billing.result(db.rpc('record_paid_upgrade_refund_observation', {
      p_quote: quote.id, p_link: link.id, p_payment: payment.id, p_order: payment.order_id,
      p_total: payment.amount, p_currency: payment.currency, p_payment_created: iso(payment.created_at),
      p_link_updated: iso(link.updated_at), p_provider_refunded: payment.amount_refunded
    }));
  }
  return billing.result(db.rpc('record_paid_upgrade_proration_capture', {
    ...identity, p_link: link.id, p_payment: payment.id, p_order: payment.order_id,
    p_amount: payment.amount, p_currency: payment.currency,
    p_created: iso(payment.created_at), p_payment_updated: iso(link.updated_at)
  }));
}

async function readFinancialAdjustmentLink(binding, order, payment, deps) {
  const context = await loadUpgradeEvidence(binding, deps);
  const { gateway, quote, readIntent, subscription } = context;
  const identity = { p_quote: quote.id, p_brand: subscription.brand_id, p_owner: quote.owner_user_id };
  const intent = await readIntent();
  const terms = prorationTerms(quote, intent);
  if (!intent.proration_claimed_at || order.id !== payment.order_id || order.receipt !== terms.reference ||
      order.currency !== quote.currency || order.amount !== quote.total_paise || order.amount_paid !== quote.total_paise ||
      order.amount_due !== 0 || order.status !== 'paid') throw new Error('paid_upgrade_adjustment_order_mismatch');
  const bound = await bindProrationLink(context, identity, intent);
  const id = bound.proration_link_id;
  const link = requireProrationLink(await gateway.paymentLink(id), id, terms, bound);
  const allocation = capturedAllocation(quote, link);
  requireCapturedProrationPayment(quote, link, allocation, payment);
  return { linkId: link.id, paymentCreated: iso(payment.created_at), linkUpdated: iso(link.updated_at) };
}

async function verifyProrationCapture(owner, deps) {
  const context = await loadUpgrade(owner, deps);
  const { quote, readIntent } = context;
  const identity = { p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId };
  const intent = await readIntent();
  if (!intent.proration_claimed_at) throw new Error('paid_upgrade_payment_not_claimed');
  const bound = await bindProrationLink(context, identity, intent);
  return verifyBoundProrationCapture(context, identity, bound);
}

async function verifyBoundProrationCapture(context, identity, bound) {
  const { gateway, quote } = context;
  const id = bound.proration_link_id;
  const link = requireProrationLink(await gateway.paymentLink(id), id, prorationTerms(quote, bound), bound);
  const captured = await captureProration(context, identity, link);
  if (captured.proration_financial_review_at) throw new Error('paid_upgrade_application_requires_review');
  return captured;
}

async function applyVerifiedUpgrade(owner, deps) {
  if (process.env.AI_WALLET_FOUNDATION_ENABLED !== 'true') throw new Error('paid_upgrade_usage_cycle_unavailable');
  return applyLoadedUpgrade(owner, await loadUpgrade(owner, deps));
}

async function applyLoadedUpgrade(owner, context) {
  if (process.env.AI_WALLET_FOUNDATION_ENABLED !== 'true') throw new Error('paid_upgrade_usage_cycle_unavailable');
  const { db, gateway, quote, readIntent, readSubscription } = context;
  const identity = { p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId };
  const intent = await readIntent();
  if (intent.applied_at) return intent;
  if (intent.proration_outcome !== 'captured' || intent.abort_requested_at || intent.proration_partial_review_at ||
      intent.proration_financial_review_at || intent.paid_handoff_hold_at ||
      Date.parse(intent.proration_outcome_at) >= Date.parse(intent.proration_expires_at)) {
    throw new Error('paid_upgrade_application_requires_review');
  }
  const plan = plans.find(p => p.id === quote.target_plan_version);
  if (!plan || plan.amount_paise !== quote.target_amount_paise || plan.currency !== quote.currency ||
      await billing.verifiedProviderPlan(plan, gateway) !== intent.target_provider_plan_id) {
    throw new Error('paid_upgrade_catalog_changed');
  }
  await verifyBoundProrationCapture(context, identity, intent);
  await requireAuthorizedMandate(context, intent, await readBoundMandate(context, intent));
  let predecessor = await readPredecessorEvidence(context, { allowRetired: true });
  if (predecessor.status === 'paused') {
    const attempt = await billing.result(db.rpc('claim_paid_upgrade_retirement', identity));
    if (attempt === null) throw new Error('paid_upgrade_retirement_pending');
    const [current, latest] = await Promise.all([readSubscription(), readIntent()]);
    if (current.cancel_requested_at || current.cancelled_at || current.review_required ||
        current.renewal_charge_review_required || current.subscription_refund_review_required ||
        latest.proration_financial_review_at || latest.paid_handoff_hold_at ||
        latest.abort_requested_at) throw new Error('paid_upgrade_application_requires_review');
    try {
      await gateway.cancel(predecessor.id);
    } catch (error) {
      if (error.httpStatus === 429) {
        await billing.result(db.rpc('defer_paid_upgrade_retirement', {
          ...identity, p_attempt: attempt, p_retry_seconds: error.retryAfterSeconds
        }));
      }
      throw error;
    }
    predecessor = await readPredecessorEvidence(context, { allowRetired: true });
  } else if (!intent.retirement_started_at) {
    throw new Error('paid_upgrade_retirement_unowned');
  }
  if (predecessor.status !== 'cancelled' || !Number.isSafeInteger(predecessor.ended_at)) {
    throw new Error('paid_upgrade_retirement_pending');
  }
  // Cancellation can take time. Verify both the paid checkout and new
  // future debit again before committing any entitlement or allowance.
  const captured = await verifyBoundProrationCapture(context, identity, intent);
  const candidate = await requireAuthorizedMandate(context, intent, await readBoundMandate(context, intent));
  return billing.result(db.rpc('apply_verified_paid_upgrade', {
    ...identity, p_predecessor: predecessor.id, p_predecessor_plan: predecessor.plan_id,
    p_predecessor_start: iso(predecessor.start_at), p_predecessor_ended: iso(predecessor.ended_at),
    p_candidate: candidate.id, p_charge_at: iso(candidate.charge_at), p_payment: captured.proration_payment_id,
    p_features: plan.features, p_calls: plan.max_calls_per_day, p_tokens: plan.max_tokens_per_day
  }));
}

function prorationClosureArgs(identity, link) {
  const terminalAt = link.status === 'expired' ? link.expired_at : link.cancelled_at;
  if (!CLOSED_STATES.has(link.status) || link.amount_paid !== 0 ||
      !(link.payments === null || (Array.isArray(link.payments) && link.payments.length === 0)) ||
      !Number.isSafeInteger(terminalAt) || terminalAt < link.created_at ||
      (link.status === 'expired' && terminalAt < link.expire_by)) {
    throw new Error('paid_upgrade_proration_closure_unverified');
  }
  return { ...identity, p_link: link.id, p_status: link.status, p_paid: link.amount_paid, p_terminal_at: iso(terminalAt) };
}

async function reconcileProrationEvent({ subscriptionId, quoteId, linkId, isPaymentEvent }, deps) {
  const context = await loadUpgradeEvidence({ quoteId, subscriptionId }, deps);
  const { db, gateway, quote, readIntent, subscription } = context;
  const identity = { p_quote: quote.id, p_brand: subscription.brand_id, p_owner: quote.owner_user_id };
  const intent = await readIntent();
  if (!intent.proration_claimed_at ||
      (intent.proration_link_id && intent.proration_link_id !== linkId)) {
    throw new Error('paid_upgrade_payment_link_conflict');
  }
  const bound = await bindProrationLink(context, identity, intent, { id: linkId });
  if (bound.proration_link_id !== linkId) throw new Error('paid_upgrade_payment_link_conflict');
  const link = requireProrationLink(await gateway.paymentLink(linkId), linkId, prorationTerms(quote, bound), bound);
  // Read-back controls the lifecycle even if a signed delivery is stale.
  if (link.status === 'paid') {
    await captureProration(context, identity, link);
    return 'captured';
  }
  if (link.status === 'partially_paid' && Number.isSafeInteger(link.amount_paid) &&
      link.amount_paid > 0 && link.amount_paid < quote.total_paise) return 'partial_review';
  // A positive-payment delivery and an apparently unpaid provider read may
  // reflect a propagation delay. Leave both mandates fenced for a retry.
  if (isPaymentEvent) throw new Error('paid_upgrade_payment_webhook_reconciliation_pending');
  if (bound.proration_partial_review_at) throw new Error('paid_upgrade_proration_partial_payment_review');
  const closure = prorationClosureArgs(identity, link);
  await billing.result(db.rpc('request_paid_upgrade_abort', identity));
  await billing.result(db.rpc('record_paid_upgrade_proration_closed', closure));
  return 'unpaid';
}

async function closeProration(context, identity, intent) {
  if (intent.proration_outcome === 'captured') throw new Error('paid_upgrade_proration_already_captured');
  if (intent.proration_partial_review_at) throw new Error('paid_upgrade_proration_partial_payment_review');
  if (CLOSED_STATES.has(intent.proration_outcome)) return intent;
  const { db, gateway, quote } = context;
  const bound = await bindProrationLink(context, identity, intent);
  const id = bound.proration_link_id;
  const terms = prorationTerms(quote, bound);
  const readLink = async () => requireProrationLink(await gateway.paymentLink(id), id, terms, bound);
  let link = await readLink();
  if (link.status === 'created' && link.amount_paid === 0 && link.payments === null) {
    await gateway.cancelPaymentLink(id);
    link = await readLink();
  }
  if (link.status === 'paid') {
    await captureProration(context, identity, link);
    throw new Error('paid_upgrade_proration_already_captured');
  }
  return billing.result(db.rpc('record_paid_upgrade_proration_closed', prorationClosureArgs(identity, link)));
}

async function closeCandidate(owner, context, intent) {
  const { db, quote } = context;
  const remote = await ensureCandidateClosed(context, intent);
  return billing.result(db.rpc('record_paid_upgrade_candidate_closed', {
    p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId,
    p_candidate: remote.id, p_status: remote.status, p_paid_count: remote.paid_count
  }));
}

async function ensureCandidateClosed({ gateway, quote }, intent) {
  const candidateId = intent.provider_subscription_id;
  const terms = mandateTerms(quote, intent);
  async function readCandidate() {
    const remote = await gateway.get(candidateId);
    requireMandateEvidence(remote, candidateId, terms, quote.provider_subscription_id, PRE_CAPTURE_STATES);
    if (remote.created_at * 1000 !== Date.parse(intent.provider_created_at) ||
        remote.current_start !== null || remote.current_end !== null) {
      throw new Error('paid_upgrade_candidate_closure_unverified');
    }
    await verifyAuthorizationHistory(gateway, candidateId, quote.currency);
    return remote;
  }

  let remote = await readCandidate();
  if (!CLOSED_STATES.has(remote.status)) {
    // Cancellation is terminal for this exact mandate. A later recovery
    // starts with a new provider read, including after a network failure.
    await gateway.cancel(candidateId);
    remote = await readCandidate();
  }
  if (!CLOSED_STATES.has(remote.status) || remote.charge_at !== null) {
    throw new Error('paid_upgrade_candidate_closure_unverified');
  }
  return remote;
}

async function abort(owner, deps) {
  return abortLoadedUpgrade(owner, await loadUpgrade(owner, deps));
}

async function abortLoadedUpgrade(owner, context) {
  const { db, gateway, quote, readSubscription } = context;
  const identity = { p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId };
  let intent = await billing.result(db.rpc('request_paid_upgrade_abort', identity));
  if (intent.closed_unstarted_at || intent.closed_aborted_at) return intent;
  if (intent.proration_claimed_at) intent = await closeProration(context, identity, intent);
  if (!intent.provider_subscription_id) intent = await bindCandidate(owner, context, intent);
  if (!intent.abort_candidate_closed_at) intent = await closeCandidate(owner, context, intent);

  const subscription = await readSubscription();
  let predecessor;
  if (subscription.cancel_requested_at) {
    if (!subscription.cancelled_at || subscription.provider_status !== 'cancelled') {
      throw new Error('paid_upgrade_predecessor_cancellation_pending');
    }
    predecessor = await gateway.get(quote.provider_subscription_id);
    if (predecessor.id !== quote.provider_subscription_id || predecessor.plan_id !== subscription.provider_plan_id ||
        predecessor.status !== 'cancelled' || predecessor.charge_at !== null) {
      throw new Error('paid_upgrade_abort_predecessor_unverified');
    }
  } else {
    let resumeAttempt = intent.abort_resume_attempt;
    predecessor = await readPredecessorEvidence({ ...context, subscription });
    if (predecessor.status === 'paused') {
      if (!intent.predecessor_pause_claimed_at) throw new Error('paid_upgrade_predecessor_pause_unowned');
      if (!intent.predecessor_pause_verified_at) await recordPredecessorPause(owner, context, predecessor);
      resumeAttempt = await billing.result(db.rpc('claim_paid_upgrade_predecessor_resume', identity));
      if (resumeAttempt === null) throw new Error('paid_upgrade_predecessor_resume_pending');
      const current = await readSubscription();
      if (current.cancel_requested_at || current.cancelled_at) {
        throw new Error('paid_upgrade_predecessor_cancellation_pending');
      }
      try {
        await gateway.resumeSubscription(predecessor.id);
      } catch (error) {
        if (error.httpStatus === 429) {
          await billing.result(db.rpc('defer_paid_upgrade_predecessor_resume', {
            ...identity, p_attempt: resumeAttempt,
            p_retry_seconds: Math.max(error.retryAfterSeconds, 60 * 2 ** (resumeAttempt - 1))
          }));
        }
        throw error;
      }
      predecessor = await readPredecessorEvidence({ ...context, subscription });
    }
    if (predecessor.status !== 'active' ||
        (intent.predecessor_pause_claimed_at && !resumeAttempt)) {
      throw new Error('paid_upgrade_predecessor_resume_pending');
    }
  }

  return billing.result(db.rpc('finish_paid_upgrade_abort', {
    ...identity, p_predecessor: predecessor.id, p_status: predecessor.status,
    p_charge_at: predecessor.charge_at == null ? null : iso(predecessor.charge_at),
    p_period_start: predecessor.current_start == null ? null : iso(predecessor.current_start),
    p_period_end: predecessor.current_end == null ? null : iso(predecessor.current_end)
  }));
}

async function recoverPaidHandoff(owner, context, identity) {
  const { db } = context;
  const intent = await billing.result(db.rpc('hold_unapplicable_paid_upgrade', identity));
  if (intent.applied_at) return 'done';
  if (!intent.paid_handoff_hold_at) {
    await applyLoadedUpgrade(owner, context);
    return 'done';
  }
  // A held checkout cannot switch tiers. Stop its future mandate only when
  // the exact candidate has no recurring charge. Paid funds stay recorded.
  if (!intent.paid_handoff_candidate_closed_at) {
    const remote = await ensureCandidateClosed(context, intent);
    await billing.result(db.rpc('record_held_upgrade_candidate_closed', {
      ...identity, p_candidate: remote.id, p_status: remote.status, p_paid_count: remote.paid_count
    }));
  }
  return 'review';
}

async function recover(owner, deps) {
  return recoverLoadedUpgrade(owner, await loadUpgrade(owner, deps));
}

async function recoverClaimedUpgrade({ quoteId }, deps) {
  if (!enabled()) throw new Error('paid_upgrade_unavailable');
  if (!UUID.test(quoteId || '')) throw new Error('invalid_upgrade_quote');
  const binding = await billing.result(deps.db.from('billing_paid_upgrade_quotes')
    .select('subscription_id').eq('id', quoteId).single());
  if (!binding?.subscription_id) throw new Error('paid_upgrade_provider_binding_required');
  const context = await loadUpgrade({ quoteId }, deps, binding.subscription_id);
  return recoverLoadedUpgrade({
    brandId: context.subscription.brand_id, userId: context.quote.owner_user_id
  }, context);
}

async function recoverLoadedUpgrade(owner, context) {
  const { db, gateway, quote, readIntent, subscription } = context;
  const identity = { p_quote: quote.id, p_brand: owner.brandId, p_owner: owner.userId };
  let intent = await readIntent();
  if (intent.applied_at || intent.closed_aborted_at || intent.closed_unstarted_at) return 'done';
  if (intent.proration_outcome === 'captured' || intent.proration_partial_review_at || intent.paid_handoff_hold_at) {
    return recoverPaidHandoff(owner, context, identity);
  }

  let dueToAbort = Boolean(intent.abort_requested_at || subscription.cancel_requested_at);
  if (intent.proration_claimed_at && !intent.proration_outcome) {
    intent = await bindProrationLink(context, identity, intent);
    const id = intent.proration_link_id;
    const link = requireProrationLink(await gateway.paymentLink(id), id, prorationTerms(quote, intent), intent);
    if (link.status === 'paid') {
      await captureProration(context, identity, link);
      return recoverPaidHandoff(owner, context, identity);
    }
    if (link.status === 'partially_paid') {
      await billing.result(db.rpc('record_paid_upgrade_partial_observation', {
        ...identity, p_link: link.id, p_paid: link.amount_paid
      }));
      return recoverPaidHandoff(owner, context, identity);
    }
    dueToAbort ||= CLOSED_STATES.has(link.status) || Date.now() >= link.expire_by * 1000;
  } else if (intent.proration_claimed_at) {
    dueToAbort ||= CLOSED_STATES.has(intent.proration_outcome);
  } else {
    dueToAbort ||= Date.now() >= Date.parse(quote.expires_at);
    if (!dueToAbort && intent.provider_bound_at && intent.predecessor_pause_verified_at &&
        !intent.mandate_authorization_verified_at && !subscription.review_required &&
        !subscription.renewal_charge_review_required && !subscription.subscription_refund_review_required) {
      await readAndRecordAuthorization(owner, context);
    }
  }
  if (!dueToAbort) return 'waiting';
  await abortLoadedUpgrade(owner, context);
  return 'done';
}

module.exports = {
  enabled, providerEvidenceEnabled, prepare, preparePredecessorHold, verifyAuthorization, verifyProviderAuthorization, authorizationSession, prepareProration,
  prorationCheckoutUrl, verifyProrationCapture,
  readFinancialAdjustmentLink, reconcileProrationEvent, abort, applyVerifiedUpgrade, recover, recoverClaimedUpgrade
};
