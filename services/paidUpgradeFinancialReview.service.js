const billing = require('./subscriptionBilling.service');
const upgrade = require('./paidUpgradeMandate.service');
const { quoteFromReference } = require('./paidUpgradeWebhook.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund } = require('./razorpayRefundEvidence.service');

const PAYMENT_ID = /^pay_[A-Za-z0-9]{1,100}$/;
const ORDER_ID = /^order_[A-Za-z0-9]{1,100}$/;
const DISPUTE_ID = /^disp_[A-Za-z0-9]{1,100}$/;
const DISPUTE_EVENTS = new Set([
  'payment.dispute.created', 'payment.dispute.under_review', 'payment.dispute.action_required',
  'payment.dispute.won', 'payment.dispute.lost', 'payment.dispute.closed'
]);
const DISPUTE_STATUSES = new Set(['open', 'under_review', 'action_required', 'won', 'lost', 'closed', 'accepted']);
const DISPUTE_PHASES = new Set(['fraud', 'retrieval', 'chargeback', 'pre_arbitration', 'arbitration']);

async function resolveTarget(paymentId, { db, gateway }) {
  const intent = await billing.result(db.from('billing_paid_upgrade_intents').select('quote_id,proration_link_id,proration_order_id')
    .eq('proration_payment_id', paymentId).maybeSingle());
  if (!intent && !upgrade.enabled()) {
    const unresolved = await billing.result(db.from('billing_paid_upgrade_intents').select('quote_id')
      .not('proration_claimed_at', 'is', null).is('proration_payment_id', null).limit(1));
    if (!unresolved.length) return null;
  }
  const payment = await gateway.payment(paymentId);
  if (payment?.id !== paymentId) throw new Error('paid_upgrade_adjustment_payment_mismatch');
  if (intent) {
    if (payment.order_id !== intent.proration_order_id) throw new Error('paid_upgrade_adjustment_order_mismatch');
    return { quoteId: intent.quote_id, linkId: intent.proration_link_id, payment };
  }
  if (!ORDER_ID.test(payment.order_id || '')) return null;
  const order = await gateway.order(payment.order_id);
  const quoteId = quoteFromReference(order?.receipt);
  if (!quoteId) return null;
  const claimed = await billing.result(db.from('billing_paid_upgrade_intents').select('subscription_id,proration_claimed_at')
    .eq('quote_id', quoteId).maybeSingle());
  if (!claimed?.proration_claimed_at) return null;

  const link = await upgrade.readFinancialAdjustmentLink({ quoteId, subscriptionId: claimed.subscription_id },
    order, payment, { db, gateway });
  return { quoteId, payment, ...link };
}

function adjustmentArgs({ quoteId, linkId, payment, paymentCreated, linkUpdated }) {
  return {
    p_quote: quoteId, p_link: linkId, p_order: payment.order_id, p_payment: payment.id,
    p_total: payment.amount, p_currency: payment.currency,
    p_payment_created: paymentCreated ?? null, p_link_updated: linkUpdated ?? null
  };
}

async function recordRefund(event) {
  if (!upgrade.providerEvidenceEnabled()) return false;
  const claimed = processedRefund(event);
  if (!claimed) return false;
  const deps = billing.dependencies();
  const target = await resolveTarget(claimed.payment_id, deps);
  if (!target) return false;
  verifyRefundPayment(claimed, target.payment);
  const refund = await deps.gateway.refund(target.payment.id, claimed.id);
  verifyProcessedRefund(claimed, refund);
  await billing.result(deps.db.rpc('record_verified_paid_upgrade_refund', {
    ...adjustmentArgs(target),
    p_refund: refund.id, p_refund_amount: refund.amount, p_provider_refunded: target.payment.amount_refunded
  }));
  return true;
}

function disputeClaim(event) {
  if (!DISPUTE_EVENTS.has(event?.event)) return null;
  const claim = event.payload?.dispute?.entity;
  if (!DISPUTE_ID.test(claim?.id || '') || !PAYMENT_ID.test(claim?.payment_id || '')) {
    throw new Error('invalid_paid_upgrade_dispute_identity');
  }
  return claim;
}

function verifyDispute(claim, payment, dispute) {
  const validPayment = (payment.status === 'captured' && payment.captured === true) ||
    (payment.status === 'refunded' && Number.isSafeInteger(payment.amount_refunded) &&
      payment.amount_refunded > 0 && payment.amount_refunded <= payment.amount);
  if (dispute?.id !== claim.id || claim.payment_id !== payment.id || dispute.payment_id !== payment.id || dispute.currency !== payment.currency ||
      !validPayment ||
      !Number.isSafeInteger(dispute.amount) || dispute.amount <= 0 || dispute.amount > payment.amount ||
      !DISPUTE_STATUSES.has(dispute.status) || !DISPUTE_PHASES.has(dispute.phase) ||
      (dispute.amount_deducted != null && (!Number.isSafeInteger(dispute.amount_deducted) ||
        dispute.amount_deducted < 0 || dispute.amount_deducted > dispute.amount))) {
    throw new Error('paid_upgrade_dispute_evidence_mismatch');
  }
}

async function recordDispute(event) {
  if (!upgrade.providerEvidenceEnabled()) return false;
  const claim = disputeClaim(event);
  if (!claim) return false;
  const deps = billing.dependencies();
  const target = await resolveTarget(claim.payment_id, deps);
  if (!target) return false;
  const dispute = await deps.gateway.dispute(claim.id);
  verifyDispute(claim, target.payment, dispute);
  await billing.result(deps.db.rpc('record_verified_paid_upgrade_dispute', {
    ...adjustmentArgs(target),
    p_dispute: dispute.id, p_status: dispute.status, p_phase: dispute.phase, p_amount: dispute.amount,
    p_deducted: dispute.amount_deducted ?? null
  }));
  return true;
}

module.exports = { DISPUTE_EVENTS, disputeClaim, verifyDispute, recordRefund, recordDispute };
