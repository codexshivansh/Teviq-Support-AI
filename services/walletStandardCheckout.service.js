const { createHash } = require('node:crypto');

const ORDER = /^order_[A-Za-z0-9]+$/;
const CUSTOMER = /^cust_[A-Za-z0-9]+$/;
const PAYMENT = /^pay_[A-Za-z0-9]+$/;
const TOKEN = /^token_[A-Za-z0-9$]+$/;
const CHECKOUT_KEY = /^rzp_test_[A-Za-z0-9]+$/;
const AMOUNT = 100;
const FREQUENCY = 'as_presented';
const PAYMENT_STATES = new Set(['created', 'authorized', 'captured', 'refunded', 'failed']);

const epoch = date => Date.parse(date) / 1000;
const iso = seconds => new Date(seconds * 1000).toISOString();
const mismatch = () => Object.assign(new Error('wallet_mandate_provider_evidence_mismatch'), { statusCode: 409 });
const receipt = id => 'wr_' + id.toLowerCase().replaceAll('-', '');
const customerReference = ({ brandId, userId }) => createHash('sha256').update(JSON.stringify([brandId, userId])).digest('hex');

async function rpc(db, method, args) {
  const { data, error } = await db.rpc(method, args);
  if (error) throw error;
  return data;
}

function providerTerms(consent, registration, customer) {
  const mandateTerms = { max_amount: Number(consent.total_paise), expire_at: epoch(registration.mandate_expires_at), frequency: FREQUENCY };
  const notes = {
    teviq_wallet_customer: customer, teviq_wallet_max: String(mandateTerms.max_amount),
    teviq_wallet_expiry: String(mandateTerms.expire_at), teviq_wallet_frequency: FREQUENCY
  };
  return { mandateTerms, notes };
}

function verifyOrder(order, orderId, customerId, consent, registration) {
  const { mandateTerms, notes } = providerTerms(consent, registration, customerId);
  if (order?.id !== orderId || !ORDER.test(order.id) || order.receipt !== receipt(consent.id) ||
      order.amount !== AMOUNT || order.currency !== consent.currency || order.currency !== 'INR' ||
      !Number.isSafeInteger(order.created_at) || order.created_at < epoch(registration.created_at) ||
      order.created_at >= epoch(registration.checkout_expires_at) || order.created_at > Date.now() / 1000 ||
      (order.customer_id != null && order.customer_id !== customerId) ||
      Object.entries(notes).some(([key, expected]) => order.notes?.[key] !== expected)) throw mismatch();
  // The direct Razorpay order response can omit the token options. When it
  // returns the options, reject any difference from our admitted request.
  if (order.token && (order.token.method !== 'upi' ||
    Object.entries(mandateTerms).some(([key, expected]) => order.token[key] !== expected))) throw mismatch();
}

async function bind(input, consent, registration, { db, gateway }) {
  const { name, email, contact } = input;
  const reference = customerReference(input);
  const customer = await gateway.createWalletMandateCustomer({ name: name.trim(), email, contact, reference });
  if (!CUSTOMER.test(customer?.id || '') || customer.notes?.teviq_wallet_customer !== reference ||
      customer.email?.toLowerCase() !== email.toLowerCase() || String(customer.contact ?? '').replace(/^\+91/, '') !== contact) {
    throw mismatch();
  }
  const order = await gateway.createWalletMandateOrder({
    customerId: customer.id, receipt: receipt(consent.id), ...providerTerms(consent, registration, customer.id)
  });
  if (!ORDER.test(order?.id || '')) throw mismatch();
  await bindVerifiedOrder(input, consent, registration, { db, gateway }, order.id, customer.id);
}

async function bindVerifiedOrder(input, consent, registration, { db, gateway }, orderId, customerId) {
  const verified = await gateway.order(orderId);
  verifyOrder(verified, orderId, customerId, consent, registration);
  if (verified.status !== 'created' || verified.attempts !== 0 || verified.amount_paid !== 0 || verified.amount_due !== AMOUNT) throw mismatch();
  const result = await rpc(db, 'bind_wallet_standard_checkout', {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId, p_order: orderId, p_customer: customerId,
    p_amount: Number(consent.total_paise), p_expiry: registration.mandate_expires_at
  });
  if (!['bound', 'already_bound'].includes(result)) throw new Error('wallet_mandate_write_unconfirmed');
}

async function recover(input, consent, registration, deps) {
  if (consent.disabled_at || Date.now() >= Date.parse(registration.checkout_expires_at)) return false;
  const orders = await deps.gateway.findOrdersByReceipt(receipt(consent.id));
  if (!orders.length) return false;
  const order = orders[0];
  const customerId = order?.notes?.teviq_wallet_customer;
  if (orders.length !== 1 || !ORDER.test(order?.id || '') || !CUSTOMER.test(customerId || '')) throw mismatch();
  const customer = await deps.gateway.walletMandateCustomer(customerId);
  if (customer?.id !== customerId || customer.notes?.teviq_wallet_customer !== customerReference(input)) throw mismatch();
  await bindVerifiedOrder(input, consent, registration, deps, order.id, customerId);
  return true;
}

async function readPayment(gateway, order, customerId) {
  if (!['created', 'attempted', 'paid'].includes(order.status) || !Number.isSafeInteger(order.attempts) || order.attempts < 0) {
    throw mismatch();
  }
  const payments = await gateway.paymentsForOrder(order.id);
  if (payments.length !== order.attempts) return { pending: true };
  if (new Set(payments.map(payment => payment?.id)).size !== payments.length || payments.some(payment =>
    !PAYMENT.test(payment?.id || '') || payment.order_id !== order.id || !PAYMENT_STATES.has(payment.status))) throw mismatch();
  if (payments.some(payment => ['created', 'authorized'].includes(payment.status))) return { pending: true };
  const captured = payments.filter(payment => ['captured', 'refunded'].includes(payment.status));
  if (captured.length > 1) throw mismatch();
  if (!captured.length) {
    if (order.status === 'paid') return { pending: true };
    if (order.amount_paid !== 0 || order.amount_due !== AMOUNT) throw mismatch();
    return {};
  }
  const payment = await gateway.payment(captured[0].id);
  if (payment?.id !== captured[0].id || payment.order_id !== order.id || payment.customer_id !== customerId ||
    payment.method !== 'upi' || payment.amount !== AMOUNT || payment.currency !== 'INR' ||
    !Number.isSafeInteger(payment.amount_refunded) || payment.amount_refunded < 0 || payment.amount_refunded > AMOUNT) throw mismatch();
  if (['captured', 'refunded'].includes(payment.status) && payment.amount_refunded > 0) {
    if (order.status !== 'paid' || order.amount_paid !== AMOUNT || order.amount_due !== 0) throw mismatch();
    return { refunded: true, payment };
  }
  if (payment.status === 'refunded') throw mismatch();
  if (payment.status !== 'captured' || payment.captured !== true || order.status !== 'paid') return { pending: true };
  if (order.amount_paid !== AMOUNT || order.amount_due !== 0) throw mismatch();
  return { payment };
}

const latePending = { status: 'late_revocation_pending' };
const lateClosed = { status: 'disabled', registrationCheckout: 'closed', lateMandateClosed: true };
const terminalTokenStates = ['cancelled', 'rejected'];

async function closeLateMandate({ db, gateway, deferLateRevocation, cancelledTokenId }, registration, evidence, payment) {
  if (deferLateRevocation) return { status: 'late_recovery_scheduled' };
  if (!TOKEN.test(payment.token_id || '')) return latePending;
  if (cancelledTokenId && payment.token_id !== cancelledTokenId) throw mismatch();
  async function scopedTokenStatus() {
    const matches = (await gateway.customerTokens(evidence.p_customer)).filter(token => token?.id === payment.token_id);
    if (matches.length === 0) return undefined;
    const token = matches[0];
    if (matches.length !== 1 || token.method !== 'upi' || !Number.isSafeInteger(token.created_at) ||
      token.created_at < Math.floor(epoch(registration.checkout_opened_at)) || token.created_at > Date.now() / 1000) throw mismatch();
    return token.recurring_details?.status;
  }
  const sync = status => rpc(db, 'reconcile_late_wallet_mandate', {
    p_id: evidence.p_id, p_brand: evidence.p_brand, p_owner: evidence.p_owner,
    p_order: evidence.p_order, p_customer: evidence.p_customer, p_payment: evidence.p_payment,
    p_token: payment.token_id, p_provider_status: status
  });
  const state = await scopedTokenStatus();
  if (cancelledTokenId && state !== 'cancelled') return latePending;
  if (!['initiated', 'confirmed', 'paused', ...terminalTokenStates].includes(state)) return latePending;
  const claim = await sync(state);
  if (claim === 'closed') return lateClosed;
  if (cancelledTokenId || claim !== 'claimed') return latePending;
  try { await gateway.cancelWalletMandate(evidence.p_customer, payment.token_id); } catch {
    // A lost response is resolved by the independent read below.
  }
  const latest = await scopedTokenStatus();
  return terminalTokenStates.includes(latest) && await sync(latest) === 'closed' ? lateClosed : latePending;
}

async function inspect(input, consent, registration, { db, gateway, deferLateRevocation, cancelledTokenId }, open = false) {
  if (registration.late_token_closed_at) {
    if (input.expectedPaymentId && input.expectedPaymentId !== registration.late_payment_id) throw mismatch();
    return lateClosed;
  }
  if (!registration.provider_order_id) return { status: consent.disabled_at ? 'disabled' : 'creation_unconfirmed' };
  const customerId = registration.provider_customer_id;
  const order = await gateway.order(registration.provider_order_id);
  verifyOrder(order, registration.provider_order_id, customerId, consent, registration);
  const { pending, refunded, payment } = await readPayment(gateway, order, customerId);
  const deadline = epoch(registration.checkout_expires_at);
  if (!payment) {
    if (pending || input.expectedPaymentId) return consent.disabled_at ? latePending : { status: 'authorization_pending' };
    if (consent.disabled_at) return { status: 'disabled', registrationCheckout: registration.checkout_opened_at ? 'unconfirmed' : 'closed' };
    if (Date.now() / 1000 >= deadline) return { status: 'expired' };
    if (!open) return { status: 'awaiting_authorization' };
    if (!CHECKOUT_KEY.test(gateway.keyId || '')) throw mismatch();
    const outcome = await rpc(db, 'open_wallet_standard_checkout', {
      p_id: consent.id, p_brand: input.brandId, p_owner: input.userId, p_order: order.id
    });
    if (outcome !== 'open') return { status: 'checkout_closed' };
    return { status: 'awaiting_authorization', standardCheckout: { keyId: gateway.keyId, orderId: order.id, customerId } };
  }

  if ((input.expectedPaymentId && payment.id !== input.expectedPaymentId) || !Number.isSafeInteger(payment.created_at) ||
    !registration.checkout_opened_at || payment.created_at < Math.floor(epoch(registration.checkout_opened_at))) throw mismatch();
  const bindEvidence = {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId, p_order: order.id, p_customer: customerId,
    p_payment: payment.id, p_payment_at: iso(payment.created_at)
  };
  if (cancelledTokenId) {
    if (consent.verified_at || payment.id !== registration.late_payment_id || cancelledTokenId !== registration.late_token_id) {
      throw mismatch();
    }
    return closeLateMandate({ db, gateway, cancelledTokenId }, registration, bindEvidence, payment);
  }
  if (!consent.verified_at && (consent.disabled_at || Date.now() / 1000 >= deadline || registration.late_payment_id)) {
    const outcome = await rpc(db, 'verify_wallet_standard_checkout', { ...bindEvidence, p_token: null, p_expiry: null });
    if (outcome !== 'review_required') throw new Error('wallet_standard_checkout_review_unconfirmed');
    return closeLateMandate({ db, gateway, deferLateRevocation }, registration, bindEvidence, payment);
  }
  if (refunded) return { status: 'registration_refunded' };

  if (!TOKEN.test(payment.token_id || '')) return { status: 'authorization_pending' };
  const matches = (await gateway.customerTokens(customerId)).filter(token => token?.id === payment.token_id);
  if (!matches.length) return { status: 'authorization_pending' };
  if (matches.length !== 1 || matches[0].method !== 'upi') throw mismatch();
  const token = matches[0];
  const tokenStatus = token.recurring_details?.status;
  if (['paused', 'rejected', 'cancelled', 'cancellation_initiated'].includes(tokenStatus)) return { status: tokenStatus };
  if (tokenStatus !== 'confirmed') return { status: 'authorization_pending' };
  // Expiry must be independently present. Never infer it from the order notes.
  const expires = epoch(registration.mandate_expires_at);
  if (token.recurring !== true || token.expired_at !== expires || !Number.isSafeInteger(token.created_at) ||
      token.created_at < Math.floor(epoch(registration.checkout_opened_at)) || token.created_at > Date.now() / 1000 ||
      (token.max_amount != null && token.max_amount !== Number(consent.total_paise)) ||
      (token.frequency != null && token.frequency !== FREQUENCY)) throw mismatch();
  const outcome = await rpc(db, 'verify_wallet_standard_checkout', {
    ...bindEvidence, p_token: token.id, p_expiry: iso(expires)
  });
  if (outcome === 'review_required') return closeLateMandate({ db, gateway, deferLateRevocation }, registration, bindEvidence, payment);
  if (!['verified', 'already_verified'].includes(outcome)) throw new Error('wallet_mandate_write_unconfirmed');
  return { status: 'authorized', verifiedExpiresAt: iso(expires) };
}

async function readVerifiedAuthorization(gateway, consent, registration) {
  const customerId = registration.provider_customer_id;
  if (customerId !== consent.provider_customer_id || !ORDER.test(registration.provider_order_id || '') ||
      !PAYMENT.test(consent.provider_registration_payment_id || '') || !TOKEN.test(consent.provider_token_id || '') ||
      !registration.checkout_opened_at || registration.late_payment_id) return null;
  const [order, payment] = await Promise.all([
    gateway.order(registration.provider_order_id), gateway.payment(consent.provider_registration_payment_id)
  ]);
  verifyOrder(order, registration.provider_order_id, customerId, consent, registration);
  if (order.status !== 'paid' || order.amount_paid !== AMOUNT || order.amount_due !== 0 ||
      payment?.id !== consent.provider_registration_payment_id || payment.order_id !== order.id ||
      payment.customer_id !== customerId || payment.token_id !== consent.provider_token_id ||
      payment.method !== 'upi' || payment.currency !== consent.currency || payment.amount !== AMOUNT ||
      payment.status !== 'captured' || payment.captured !== true || payment.amount_refunded !== 0 ||
      payment.created_at !== epoch(consent.provider_authorized_at)) return null;
  return payment;
}

module.exports = { bind, recover, inspect, readVerifiedAuthorization };
