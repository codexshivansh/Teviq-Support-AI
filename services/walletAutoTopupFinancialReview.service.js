const { createClient } = require('@supabase/supabase-js');
const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund, fullProcessedRefundArgs } = require('./razorpayRefundEvidence.service');
const { disputeClaim, verifyDispute } = require('./paidUpgradeFinancialReview.service');
const { enabled } = require('./walletAutoTopupCapture.service');
const EVIDENCE_LIMIT = 50;

function configuredDependencies() {
  if (!enabled()) return null;
  return {
    db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY),
    gateway: createSubscriptionGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET })
  };
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

async function readPaidOrder(row, payment, gateway) {
  const order = await gateway.order(payment.order_id);
  const dispatchedAt = Math.floor(Date.parse(row.dispatch_claimed_at) / 1000);
  if (!Number.isSafeInteger(dispatchedAt) || order?.id !== payment.order_id || order.receipt !== 'wa_' + row.id.replaceAll('-', '') ||
      order.status !== 'paid' || order.amount !== payment.amount || order.amount_paid !== payment.amount || order.amount_due !== 0 ||
      payment.amount !== Number(row.total_paise) || order.currency !== row.currency || payment.currency !== row.currency ||
      !Number.isSafeInteger(payment.created_at) || payment.created_at < dispatchedAt) {
    throw new Error('wallet_auto_topup_adjustment_order_mismatch');
  }
  return order;
}

async function reconcile(event, deps = configuredDependencies()) {
  if (!deps) return false;
  const refundClaim = processedRefund(event);
  const claim = refundClaim || disputeClaim(event);
  if (!claim) return false;
  const { db, gateway } = deps;
  const payment = await gateway.payment(claim.payment_id);
  if (payment?.id !== claim.payment_id) throw new Error('wallet_auto_topup_adjustment_payment_mismatch');
  if (!/^order_[A-Za-z0-9]+$/.test(payment.order_id || '')) return false;
  const row = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,brand_id,dispatch_claimed_at,provider_payment_id,uncredited_refund_payment_id,total_paise,currency')
    .eq('provider_order_id', payment.order_id).maybeSingle());
  if (!row) return false;
  // A separate payment on the order cannot rewrite which payment funded it.
  const recordedPaymentId = row.provider_payment_id || row.uncredited_refund_payment_id;
  if (recordedPaymentId && recordedPaymentId !== payment.id) return true;

  const order = await readPaidOrder(row, payment, gateway);
  const args = {
    p_id: row.id, p_brand: row.brand_id, p_order: order.id, p_payment: payment.id,
    p_total: payment.amount, p_currency: payment.currency, p_provider_id: claim.id,
    p_kind: refundClaim ? 'refund' : 'dispute', p_amount: null, p_cumulative_refunded: null,
    p_dispute_status: null, p_dispute_phase: null, p_amount_deducted: null
  };
  if (refundClaim) {
    verifyRefundPayment(claim, payment);
    const refund = await gateway.refund(payment.id, claim.id);
    verifyProcessedRefund(claim, refund);
    args.p_amount = refund.amount;
    args.p_cumulative_refunded = payment.amount_refunded;
  } else {
    const dispute = await gateway.dispute(claim.id);
    verifyDispute(claim, payment, dispute);
    args.p_amount = dispute.amount;
    args.p_dispute_status = dispute.status;
    args.p_dispute_phase = dispute.phase;
    args.p_amount_deducted = dispute.amount_deducted ?? null;
  }
  const state = await result(db.rpc('record_verified_wallet_auto_topup_adjustment', args));
  if (!['recorded', 'already_recorded', 'different_posted_payment'].includes(state)) {
    throw new Error('wallet_auto_topup_adjustment_write_unconfirmed');
  }
  return true;
}

async function reverseFullRefund({ reservationId, operatorUserId, requirePlatformOwner }, { db, gateway }) {
  const row = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,brand_id,provider_order_id,provider_payment_id,dispatch_claimed_at,completed_at,currency,total_paise,financial_review_at')
    .eq('id', reservationId).maybeSingle());
  if (!row) return 'not_found';
  if (!row.completed_at) return 'review_required';
  const payment = await gateway.payment(row.provider_payment_id);
  if (payment?.id !== row.provider_payment_id || payment.order_id !== row.provider_order_id) {
    throw new Error('wallet_auto_topup_adjustment_payment_mismatch');
  }
  const order = await readPaidOrder(row, payment, gateway);
  if (payment.status !== 'refunded' || payment.refund_status !== 'full' || payment.amount_refunded !== payment.amount) {
    return 'provider_refund_not_full';
  }
  const evidence = {
    p_id: row.id, p_brand: row.brand_id, p_order: order.id, p_payment: payment.id,
    p_currency: payment.currency, p_gross_refunded_paise: payment.amount_refunded, p_operator: operatorUserId
  };
  const reverse = requirePlatformOwner
    ? 'reverse_wallet_auto_topup_refund_as_platform_owner' : 'reverse_verified_full_wallet_auto_topup_refund';
  let state = row.financial_review_at
    ? await result(db.rpc(reverse, evidence))
    : 'incomplete_processed_refunds';
  if (state === 'incomplete_processed_refunds') {
    const refunds = fullProcessedRefundArgs(await gateway.refundsForPayment(payment.id), payment);
    if (!refunds) return state;
    const recover = requirePlatformOwner
      ? 'recover_posted_wallet_auto_topup_refund_as_platform_owner' : 'recover_and_reverse_posted_wallet_auto_topup_refund';
    state = await result(db.rpc(recover, { ...evidence, ...refunds }));
  }
  if (!['reversed', 'already_reversed', 'review_required', 'dispute_requires_review',
    'incomplete_processed_refunds', 'insufficient_available_credit', 'platform_owner_required'].includes(state)) {
    throw new Error('wallet_auto_topup_refund_reversal_unconfirmed');
  }
  return state;
}

async function readReviewEvidence(db, reservationId) {
  const reservation = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,brand_id,provider_order_id,provider_payment_id,uncredited_refund_payment_id,currency,total_paise,completed_at,financial_review_at,financial_review_reason,financial_resolved_at')
    .eq('id', reservationId).maybeSingle());
  if (!reservation) return null;

  const [adjustments, disputes, reversal] = await Promise.all([
    result(db.from('ai_wallet_auto_topup_adjustments')
      .select('provider_id,provider_payment_id,kind,currency,amount_paise,recorded_at').eq('reservation_id', reservationId)
      .order('recorded_at', { ascending: false }).order('provider_id').limit(EVIDENCE_LIMIT + 1)),
    result(db.from('ai_wallet_auto_topup_dispute_observations')
      .select('provider_dispute_id,status,phase,amount_deducted_paise,recorded_at,ai_wallet_auto_topup_adjustments!inner(reservation_id)')
      .eq('ai_wallet_auto_topup_adjustments.reservation_id', reservationId)
      .order('recorded_at', { ascending: false }).order('id').limit(EVIDENCE_LIMIT + 1)),
    result(db.from('ai_wallet_auto_topup_refund_reversals')
      .select('operator_user_id,currency,gross_refunded_paise,principal_subpaise,applied_at,original_credit_id,reversal_credit_id')
      .eq('reservation_id', reservationId).maybeSingle())
  ]);
  return {
    reservation,
    reversal,
    adjustments: adjustments.slice(0, EVIDENCE_LIMIT),
    disputes: disputes.slice(0, EVIDENCE_LIMIT).map(({ ai_wallet_auto_topup_adjustments, ...observation }) => observation),
    truncated: adjustments.length > EVIDENCE_LIMIT || disputes.length > EVIDENCE_LIMIT
  };
}

module.exports = { reconcile, readReviewEvidence, reverseFullRefund };
