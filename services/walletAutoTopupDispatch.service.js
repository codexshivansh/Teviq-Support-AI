const { randomUUID } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { createClient } = require('@supabase/supabase-js');
const { createBillingGateway } = require('./billingGateway.service');
const notice = require('./walletAutoTopupNotice.service');
const capture = require('./walletAutoTopupCapture.service');
const standard = require('./walletStandardCheckout.service');

const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const REFRESH_INTERVAL_MS = 60000;
const CLAIM_ROUND_TRIP_LIMIT_MS = 10000;
const RELEASABLE = new Set(['threshold_not_reached', 'spending_cap_reached', 'authorization_required', 'contact_unavailable', 'notice_expired']);

function enabled(brandId, env = process.env) {
  return notice.enabled(brandId, env) && env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED === 'true' &&
    env.WALLET_AUTO_TOPUP_DISPATCH_TEST_ENABLED === 'true';
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

function registrationContact(invoice, registration, consent) {
  const customer = invoice?.customer_details;
  if (invoice?.id !== registration.provider_invoice_id || registration.provider_customer_id !== consent.provider_customer_id ||
      invoice?.customer_id !== consent.provider_customer_id || customer?.id !== consent.provider_customer_id ||
      invoice.order_id !== registration.provider_order_id || invoice.receipt !== 'wr_' + consent.id.replaceAll('-', '') ||
      invoice.payment_id !== consent.provider_registration_payment_id || invoice.status !== 'paid' || invoice.currency !== 'INR' ||
      invoice.amount !== 100 || invoice.amount_paid !== 100 || invoice.amount_due !== 0) {
    return null;
  }
  return validateContact(customer);
}

function validateContact({ email, contact: phone }) {
  const contact = String(phone ?? '').replace(/^\+91/, '');
  if (typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^[6-9][0-9]{9}$/.test(contact)) return null;
  return { email, contact };
}

async function dispatchDue({ db, gateway, brandId, reservation, paymentAfter }) {
  const consent = await result(db.from('ai_wallet_auto_topup_consents')
    .select('id,currency,total_paise,provider_customer_id,provider_token_id,provider_registration_payment_id,provider_max_debit_paise,provider_authorized_at,provider_expires_at,verified_at,disabled_at')
    .eq('brand_id', brandId).eq('id', reservation.consent_id).single());
  const registration = await result(db.from('ai_wallet_auto_topup_registrations')
    .select('provider_customer_id,provider_invoice_id,provider_order_id,checkout_kind,created_at,checkout_expires_at,mandate_expires_at,checkout_opened_at,late_payment_id')
    .eq('consent_id', consent.id).single());
  const total = Number(reservation.total_paise);
  const orderId = reservation.provider_order_id;
  if (!ORDER_ID.test(orderId || '') || !Number.isSafeInteger(paymentAfter) || paymentAfter <= 0 ||
      reservation.currency !== 'INR' || consent.currency !== 'INR' || !Number.isSafeInteger(total) || total <= 0) {
    throw new Error('wallet_auto_topup_invalid_dispatch');
  }
  const direct = registration.checkout_kind === 'standard_checkout';
  if ((!direct && !registration.provider_invoice_id) || registration.provider_customer_id !== consent.provider_customer_id) {
    return 'authorization_required';
  }

  const [paymentProof, eligible] = await Promise.all([
    direct ? standard.readVerifiedAuthorization(gateway, consent, registration) : gateway.invoice(registration.provider_invoice_id),
    notice.hasEligibleMandate(gateway, consent, total)
  ]);
  if (!eligible || (direct && !paymentProof)) return 'authorization_required';
  const contact = direct ? validateContact(paymentProof) : registrationContact(paymentProof, registration, consent);
  if (!contact) return 'contact_unavailable';

  // The provider order and notification are the last external reads before
  // acquiring the irreversible one-attempt claim.
  const receipt = 'wa_' + reservation.id.replaceAll('-', '');
  const proof = await notice.readAndRecordNotice({
    db, gateway, reservationId: reservation.id, brandId, orderId, receipt, total,
    token: consent.provider_token_id, paymentAfter
  });
  if (proof.status !== 'delivered') return proof.status;

  const claimStarted = performance.now();
  const claim = await result(db.rpc('claim_wallet_auto_topup_recurring_payment', {
    p_id: reservation.id, p_brand: brandId, p_order: orderId, p_customer: consent.provider_customer_id,
    p_token: consent.provider_token_id, p_notice: proof.noticeId, p_delivered: proof.deliveredAt
  }));
  if (claim !== 'claimed') return claim;
  if (performance.now() - claimStarted > CLAIM_ROUND_TRIP_LIMIT_MS) return 'reconciliation_required';

  try {
    const sent = await gateway.createWalletAutoTopupPayment({
      orderId, customerId: consent.provider_customer_id, token: consent.provider_token_id, total, ...contact
    });
    if (sent?.razorpay_order_id !== orderId || !PAYMENT_ID.test(sent.razorpay_payment_id || '')) {
      return 'reconciliation_required';
    }
    // The POST response supplies a correlation hint only. Settlement still
    // requires independent provider payment and order read-back.
    const status = await capture.reconcile(orderId, sent.razorpay_payment_id, { db, gateway });
    return status === 'posted' || status === 'already_posted' ? status : 'reconciliation_required';
  } catch {
    // A gateway error may arrive after it accepted the debit. Recovery reads
    // the existing order without resubmitting or releasing its gross hold.
    return 'reconciliation_required';
  }
}

async function runTick({ brandId, env = process.env, db, gateway }) {
  if (!enabled(brandId, env)) return 'disabled';
  const reservationId = await result(db.rpc('prepare_wallet_auto_topup_tick', { p_brand: brandId, p_new_id: randomUUID() }));
  if (!reservationId) return 'idle';
  const reservation = await result(db.from('ai_wallet_auto_topup_reservations')
    .select('id,consent_id,currency,total_paise,notice_payment_after,notice_delivered_at,provider_order_id,released_at,dispatch_claimed_at')
    .eq('brand_id', brandId).eq('id', reservationId).single());
  if (reservation.released_at || reservation.dispatch_claimed_at) return 'closed';

  let outcome;
  if (!reservation.provider_order_id) {
    outcome = await notice.ensureNotice({ brandId, reservationId }, { env, db, gateway });
  } else {
    const paymentAfter = Number(reservation.notice_payment_after);
    const firstEligible = Math.max(paymentAfter, Number(reservation.notice_delivered_at || 0) + 86400);
    if (firstEligible > Date.now() / 1000) return 'notice_waiting';
    outcome = await dispatchDue({ db, gateway, brandId, reservation, paymentAfter });
  }

  if (RELEASABLE.has(outcome)) {
    const released = await result(db.rpc('release_wallet_auto_topup_before_dispatch', {
      p_id: reservationId, p_brand: brandId, p_reason: outcome
    }));
    if (released === 'reconciliation_required') return released;
  }
  return outcome;
}

function startWalletAutoTopupDispatchWorker(env = process.env) {
  const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
  if (!enabled(brandId, env)) return () => {};
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const gateway = createBillingGateway({ keyId: env.RAZORPAY_KEY_ID, keySecret: env.RAZORPAY_KEY_SECRET });
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    try {
      await runTick({ brandId, env, db, gateway });
    } catch {
      console.error('[wallet-auto-topup-dispatch] Tick unavailable; existing claims remain recorded');
    } finally {
      running = false;
    }
  }
  void drain();
  const timer = setInterval(() => void drain(), REFRESH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { runTick, startWalletAutoTopupDispatchWorker };
