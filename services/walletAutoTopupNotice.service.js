const { createClient } = require('@supabase/supabase-js');
const { createBillingGateway } = require('./billingGateway.service');
const { enabled: reconciliationEnabled } = require('./walletAutoTopupCapture.service');
const { readVerifiedAuthorization } = require('./walletStandardCheckout.service');

const RESERVATION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const NOTICE_SCHEDULE_LEAD_SECONDS = 25 * 60 * 60;
const NOTICE_ID = /^notification_[A-Za-z0-9]+$/;

function enabled(brandId, env = process.env) {
  return reconciliationEnabled(env) && env.WALLET_AUTO_TOPUP_NOTICE_TEST_ENABLED === 'true' &&
    Boolean(brandId) && env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND === brandId;
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

async function hasEligibleMandate(gateway, consent, total) {
  const now = Math.floor(Date.now() / 1000);
  const expires = Date.parse(consent.provider_expires_at) / 1000;
  if (!consent.verified_at || consent.disabled_at || !Number.isSafeInteger(expires) || expires <= now ||
      consent.provider_max_debit_paise == null || Number(consent.provider_max_debit_paise) !== total) {
    return false;
  }

  const matches = (await gateway.customerTokens(consent.provider_customer_id))
    .filter(token => token?.id === consent.provider_token_id);
  if (matches.length !== 1) return false;
  const [token] = matches;
  return token.method === 'upi' && token.recurring === true && token.recurring_details?.status === 'confirmed' &&
    (token.expired_at == null || (Number.isSafeInteger(token.expired_at) && token.expired_at >= expires)) &&
    (token.max_amount == null || token.max_amount === total) &&
    (token.frequency == null || token.frequency === 'as_presented');
}

function readEvidence(order, expected) {
  const notice = order?.notification;
  if (order?.id !== expected.orderId || order.entity !== 'order' || order.status !== 'created' ||
      order.receipt !== expected.receipt || order.currency !== 'INR' || order.amount !== expected.total ||
      order.amount_due !== expected.total || order.amount_paid !== 0 || order.attempts !== 0 ||
      !notice || !NOTICE_ID.test(notice.id || '') || notice.token_id !== expected.token ||
      notice.payment_after !== expected.paymentAfter || !Number.isSafeInteger(order.created_at) ||
      order.created_at < expected.claimEpoch || order.created_at > Math.floor(Date.now() / 1000)) {
    throw new Error('wallet_auto_topup_notice_order_evidence_mismatch');
  }

  let deliveredAt = null;
  if (notice.status === 'delivered') {
    if (!Number.isSafeInteger(notice.delivered_at) || notice.delivered_at < order.created_at ||
        notice.delivered_at > Math.floor(Date.now() / 1000)) {
      throw new Error('wallet_auto_topup_notice_delivery_evidence_mismatch');
    }
    deliveredAt = notice.delivered_at;
  }
  return { noticeId: notice.id, deliveredAt };
}

// Internal staging operation. No provider payment endpoint is called.
// The eventual dispatcher must re-read both notice and live mandate before its debit claim.
async function ensureNotice({ brandId, reservationId }, { env = process.env, db, gateway } = {}) {
  if (!enabled(brandId, env)) throw new Error('wallet_auto_topup_notice_unavailable');
  if (typeof reservationId !== 'string' || !RESERVATION_ID.test(reservationId)) {
    throw new Error('wallet_auto_topup_invalid_reservation');
  }

  db ??= createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
  gateway ??= createBillingGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  const reservation = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('consent_id,currency,total_paise,released_at,completed_at,dispatch_claimed_at,notice_payment_after,provider_order_id')
    .eq('brand_id', brandId).eq('id', reservationId).single());
  if (reservation.completed_at || reservation.dispatch_claimed_at || (reservation.released_at && !reservation.notice_payment_after)) {
    return 'closed';
  }
  const consent = await result(db.from('ai_wallet_auto_topup_consents')
    .select('id,currency,total_paise,provider_registration_payment_id,provider_authorized_at,provider_customer_id,provider_token_id,provider_max_debit_paise,provider_expires_at,verified_at,disabled_at')
    .eq('brand_id', brandId).eq('id', reservation.consent_id).single());
  const total = Number(reservation.total_paise);
  if (reservation.currency !== 'INR' || !Number.isSafeInteger(total) || total <= 0) {
    throw new Error('wallet_auto_topup_notice_invalid_amount');
  }

  const receipt = 'wa_' + reservationId.toLowerCase().replaceAll('-', '');
  let paymentAfter = Number(reservation.notice_payment_after);
  let orderId = reservation.provider_order_id;
  if (!paymentAfter) {
    if (!await hasEligibleMandate(gateway, consent, total)) return 'authorization_required';
    const registration = await result(db.from('ai_wallet_auto_topup_registrations')
      .select('checkout_kind,provider_order_id,provider_customer_id,created_at,checkout_expires_at,mandate_expires_at,checkout_opened_at,late_payment_id')
      .eq('consent_id', reservation.consent_id).maybeSingle());
    if (registration?.checkout_kind === 'standard_checkout' && !await readVerifiedAuthorization(gateway, consent, registration)) {
      return 'authorization_required';
    }

    const claim = await result(db.rpc('claim_wallet_auto_topup_notice', {
      p_id: reservationId, p_brand: brandId, p_customer: consent.provider_customer_id, p_token: consent.provider_token_id
    }).single());
    if (claim.status !== 'claimed' && claim.status !== 'reconciliation_required') return claim.status;
    paymentAfter = Number(claim.payment_after);
    if (!Number.isSafeInteger(paymentAfter) || paymentAfter <= NOTICE_SCHEDULE_LEAD_SECONDS) throw new Error('wallet_auto_topup_notice_invalid_claim');
    if (claim.status === 'claimed') {
      const created = await gateway.createWalletAutoTopupNoticeOrder({
        receipt, total, token: consent.provider_token_id, paymentAfter
      });
      orderId = created?.id;
      if (!ORDER_ID.test(orderId || '')) throw new Error('wallet_auto_topup_notice_invalid_order');
    }
  }

  if (!orderId) {
    const orders = await gateway.findOrdersByReceipt(receipt);
    if (orders.length === 0) return 'reconciliation_required';
    if (orders.length !== 1 || !ORDER_ID.test(orders[0]?.id || '')) {
      throw new Error('wallet_auto_topup_notice_order_evidence_mismatch');
    }
    orderId = orders[0].id;
  }

  const evidence = await readAndRecordNotice({
    db, gateway, reservationId, brandId, orderId, receipt, total, token: consent.provider_token_id, paymentAfter
  });
  return evidence.status;
}

async function readAndRecordNotice({ db, gateway, reservationId, brandId, orderId, receipt, total, token, paymentAfter }) {
  const order = await gateway.order(orderId);
  const { noticeId, deliveredAt } = readEvidence(order, {
    orderId, receipt, total, token, paymentAfter, claimEpoch: paymentAfter - NOTICE_SCHEDULE_LEAD_SECONDS
  });
  const status = await result(db.rpc('record_wallet_auto_topup_notice', {
    p_id: reservationId, p_brand: brandId, p_order: orderId, p_total: total, p_currency: 'INR', p_receipt: receipt,
    p_token: token, p_notice: noticeId, p_payment_after: paymentAfter, p_delivered_at: deliveredAt
  }));
  return { status, noticeId, deliveredAt };
}

module.exports = { enabled, hasEligibleMandate, ensureNotice, readAndRecordNotice };
