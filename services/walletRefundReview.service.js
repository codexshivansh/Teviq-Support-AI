const { createSubscriptionGateway } = require('./subscriptionGateway.service');
const { processedRefund, verifyRefundPayment, verifyProcessedRefund, fullProcessedRefundArgs } =
  require('./razorpayRefundEvidence.service');
const { disputeClaim, verifyDispute } = require('./paidUpgradeFinancialReview.service');
const wallet = require('./walletRecharge.service');

const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const REFUND_ID = /^rfnd_[A-Za-z0-9]+$/;

function paymentGateway() {
  return createSubscriptionGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET });
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

async function findRecharge(db, payment) {
  if (!ORDER_ID.test(payment.order_id || '')) return null;
  const row = await result(db.from('ai_wallet_recharges')
    .select('id,status,provider_payment_id,total_paise,currency')
    .eq('provider_order_id', payment.order_id).in('status', ['order_created', 'paid', 'refunded']).maybeSingle());
  if (!row || (row.provider_payment_id && row.provider_payment_id !== payment.id)) return null;
  if (Number(row.total_paise) !== payment.amount || row.currency !== payment.currency) {
    throw new Error('wallet_refund_evidence_mismatch');
  }
  return row;
}

async function recordRefundEvidence(db, recharge, payment, refund, platformOperator) {
  const rpc = platformOperator ? 'record_verified_wallet_refund_as_platform_owner' : 'record_verified_wallet_refund';
  return result(db.rpc(rpc, {
    p_recharge: recharge.id, p_order: payment.order_id, p_payment: payment.id, p_refund: refund.id,
    p_payment_amount: payment.amount, p_refund_amount: refund.amount, p_currency: refund.currency,
    p_cumulative_refunded: payment.amount_refunded,
    ...(platformOperator ? { p_operator: platformOperator } : {})
  }));
}

async function markProcessedRefundForReview(event, db, gateway) {
  const claimed = processedRefund(event);
  if (!claimed) return false;
  gateway ??= paymentGateway();
  const payment = await gateway.payment(claimed.payment_id);
  verifyRefundPayment(claimed, payment);
  const recharge = await findRecharge(db, payment);
  if (!recharge) return false;

  const refund = await gateway.refund(payment.id, claimed.id);
  verifyProcessedRefund(claimed, refund);
  if (recharge.status === 'refunded') {
    const evidence = await result(db.from('ai_wallet_refund_events').select('provider_refund_id')
      .eq('recharge_id',recharge.id).eq('provider_payment_id',payment.id).eq('provider_refund_id',refund.id)
      .eq('amount_paise',refund.amount).eq('currency',refund.currency).maybeSingle());
    if (!evidence) throw new Error('wallet_refund_evidence_mismatch');
    return true;
  }
  const recorded = await recordRefundEvidence(db, recharge, payment, refund);
  return recorded === 'recorded' || recorded === 'already_recorded';
}

async function markDisputeForReview(event, db, gateway) {
  const claimed = disputeClaim(event);
  if (!claimed) return false;
  gateway ??= paymentGateway();
  const payment = await gateway.payment(claimed.payment_id);
  if (payment?.id !== claimed.payment_id) throw new Error('wallet_dispute_payment_mismatch');
  const recharge = await findRecharge(db, payment);
  if (!recharge) return false;
  const [order, dispute] = await Promise.all([gateway.order(payment.order_id), gateway.dispute(claimed.id)]);
  verifyDispute(claimed, payment, dispute);
  verifyPaidOrder(recharge, payment, order);
  const state = await result(db.rpc('record_verified_wallet_recharge_dispute', {
    p_recharge: recharge.id, p_order: order.id, p_payment: payment.id, p_dispute: dispute.id,
    p_gross: payment.amount, p_amount: dispute.amount, p_currency: payment.currency,
    p_status: dispute.status, p_phase: dispute.phase, p_deducted: dispute.amount_deducted ?? null
  }));
  return state === 'recorded' || state === 'already_recorded';
}

function verifyPaidOrder(row, payment, order) {
  const total = Number(row.total_paise);
  if (order?.id !== payment.order_id || order.receipt !== row.id || order.status !== 'paid' ||
      order.amount !== total || order.amount_paid !== total || order.amount_due !== 0 ||
      payment.amount !== total || payment.currency !== row.currency || order.currency !== row.currency) {
    throw new Error('wallet_recharge_adjustment_order_mismatch');
  }
}

async function readVerifiedWalletRefundPayment(recharge, gateway) {
  const [payment, order] = await Promise.all([
    gateway.payment(recharge.provider_payment_id), gateway.order(recharge.provider_order_id)
  ]);
  if (payment?.id !== recharge.provider_payment_id || payment.order_id !== recharge.provider_order_id) {
    throw new Error('wallet_recharge_adjustment_payment_mismatch');
  }
  verifyPaidOrder(recharge, payment, order);
  return { payment, order };
}

async function reverseFullRefund({ rechargeId, operatorUserId, refundId, requirePlatformOwner = false },
  { db, gateway = paymentGateway() }) {
  if (requirePlatformOwner && !operatorUserId) return 'platform_owner_required';
  if (refundId != null && (typeof refundId !== 'string' || !REFUND_ID.test(refundId))) {
    throw new Error('invalid_wallet_refund_id');
  }
  const recharge = await result(db.from('ai_wallet_recharges')
    .select('id,brand_id,currency,total_paise,provider_order_id,provider_payment_id,status,refund_reversed_at')
    .eq('id', rechargeId).maybeSingle());
  if (!recharge || !wallet.enabledForBrand(recharge.brand_id)) return 'not_found';
  if (recharge.status !== 'paid' || !PAYMENT_ID.test(recharge.provider_payment_id || '')) return 'review_required';
  if (recharge.refund_reversed_at) return 'already_reversed';

  const { payment, order } = await readVerifiedWalletRefundPayment(recharge, gateway);

  if (refundId) {
    // An operator can supply the reference when signed delivery was missed.
    // The reference alone never authorizes a wallet adjustment.
    const refund = await gateway.refund(payment.id, refundId);
    const claimed = { id: refundId, payment_id: payment.id, currency: payment.currency, amount: refund?.amount };
    verifyRefundPayment(claimed, payment);
    verifyProcessedRefund(claimed, refund);
    const recorded = await recordRefundEvidence(db, recharge, payment, refund, requirePlatformOwner ? operatorUserId : undefined);
    if (recorded === 'platform_owner_required') return recorded;
    if (!['recorded', 'already_recorded'].includes(recorded)) throw new Error('wallet_recharge_refund_write_unconfirmed');
  }

  if (payment.status !== 'refunded' || payment.refund_status !== 'full' || payment.amount_refunded !== payment.amount) {
    return 'provider_refund_not_full';
  }
  const evidence = {
    p_recharge: recharge.id, p_brand: recharge.brand_id, p_order: order.id, p_payment: payment.id,
    p_currency: payment.currency, p_gross: payment.amount_refunded, p_operator: operatorUserId
  };
  const reverseRpc = requirePlatformOwner ? 'reverse_wallet_recharge_refund_as_platform_owner' : 'reverse_verified_full_wallet_recharge_refund';
  const state = await result(db.rpc(reverseRpc, evidence));
  if (!['review_required', 'incomplete_processed_refunds'].includes(state)) return state;

  // Establish the prepaid hold from the verified payment before the separate
  // refund lookup. A timeout after this point leaves the hold in place.
  const recoverRpc = requirePlatformOwner ? 'recover_wallet_recharge_refund_as_platform_owner' : 'recover_full_wallet_recharge_refund';
  const recoveryState = await result(db.rpc(recoverRpc, {
    ...evidence, p_refund_ids: null, p_refund_paise: null
  }));
  if (recoveryState !== 'incomplete_processed_refunds') return recoveryState;

  const refunds = fullProcessedRefundArgs(await gateway.refundsForPayment(payment.id), payment);
  if (!refunds) return recoveryState;
  return result(db.rpc(recoverRpc, { ...evidence, ...refunds }));
}

async function readScopedWalletRefund({ operatorUserId, brandId, reference = null, delegationId = null }, db) {
  return result(db.rpc('read_scoped_wallet_refund_target', {
    p_actor: operatorUserId, p_brand: brandId, p_reference: reference, p_delegation: delegationId
  }));
}

async function reverseScopedFullRefund({ operatorUserId, brandId, rechargeId }, { db, gateway, env = process.env }) {
  if (!wallet.enabledForBrand(brandId, env)) return { status: 'wallet_recharge_unavailable' };
  const target = await readScopedWalletRefund({ operatorUserId, brandId, reference: rechargeId }, db);
  if (!target) return { status: 'wallet_refund_permission_required' };
  if (target.status === 'not_found') return target;
  if (!target.delegationId || target.rechargeId !== rechargeId || target.brandId !== brandId ||
      target.currency !== 'INR' || !PAYMENT_ID.test(target.providerPaymentId || '') ||
      !ORDER_ID.test(target.providerOrderId || '') || typeof target.totalPaise !== 'string' ||
      !/^[1-9][0-9]{0,17}$/.test(target.totalPaise)) throw new Error('invalid_scoped_wallet_refund_target');
  const delegationId = target.delegationId;
  if (target.refundReversed === true) return { status: 'already_reversed', delegationId };

  gateway ??= createSubscriptionGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  const { payment, order } = await readVerifiedWalletRefundPayment({
    id: target.rechargeId, total_paise: target.totalPaise, currency: target.currency,
    provider_order_id: target.providerOrderId, provider_payment_id: target.providerPaymentId
  }, gateway);
  if (!Number.isSafeInteger(payment.amount) || String(payment.amount) !== target.totalPaise) {
    throw new Error('wallet_recharge_adjustment_payment_mismatch');
  }
  if (payment.status !== 'refunded' || payment.refund_status !== 'full' || payment.amount_refunded !== payment.amount) {
    return { status: 'provider_refund_not_full', delegationId };
  }

  const evidence = { p_actor: operatorUserId, p_brand: brandId, p_delegation: delegationId,
    p_recharge: target.rechargeId, p_order: order.id, p_payment: payment.id, p_currency: payment.currency, p_gross: payment.amount };
  const rpc = 'recover_scoped_wallet_recharge_refund';
  const held = await result(db.rpc(rpc, { ...evidence, p_refund_ids: null, p_refund_paise: null }));
  if (held !== 'incomplete_processed_refunds') return { status: held, delegationId };

  const refunds = fullProcessedRefundArgs(await gateway.refundsForPayment(payment.id), payment);
  if (!refunds) return { status: held, delegationId };
  return { status: await result(db.rpc(rpc, { ...evidence, ...refunds })), delegationId };
}

module.exports = { markProcessedRefundForReview, markDisputeForReview, reverseFullRefund,
  readScopedWalletRefund, reverseScopedFullRefund };
