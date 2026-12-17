const { createClient } = require('@supabase/supabase-js');
const { createBillingGateway } = require('./billingGateway.service');
const { quote: rechargeQuote } = require('./walletRecharge.service');
const { enabled: reconciliationEnabled } = require('./walletAutoTopupCapture.service');
const standard = require('./walletStandardCheckout.service');

const CONSENT_VERSION = 'wallet-auto-topup-v1';
const REGISTRATION_AMOUNT_PAISE = 100;
const PROVIDER_FREQUENCY = 'as_presented';
const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const INVOICE_ID = /^inv_[A-Za-z0-9]+$/;
const ORDER_ID = /^order_[A-Za-z0-9]+$/;
const CUSTOMER_ID = /^cust_[A-Za-z0-9]+$/;
const PAYMENT_ID = /^pay_[A-Za-z0-9]+$/;
const TOKEN_ID = /^token_[A-Za-z0-9$]+$/;
const CONSENT_SUMMARY = 'id,threshold_paise,net_paise,tax_paise,total_paise,cycle_cap_paise,disabled_at,verified_at,provider_expires_at,provider_revocation_requested_at,provider_revoked_at';

function managementEnabled(brandId, env = process.env) {
  return reconciliationEnabled(env) &&
    Boolean(brandId) && env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND === brandId;
}

function enabled(brandId, env = process.env) {
  return managementEnabled(brandId, env) && env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_ENABLED === 'true';
}

function standardEnabled(brandId, env = process.env) {
  return enabled(brandId, env) && env.WALLET_AUTO_TOPUP_STANDARD_CHECKOUT_TEST_ENABLED === 'true';
}

function dependencies(brandId) {
  if (!managementEnabled(brandId)) throw problem('wallet_mandate_unavailable', 503);
  return {
    db: createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY),
    gateway: createBillingGateway({ keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET })
  };
}

function problem(code, statusCode = 409) {
  return Object.assign(new Error(code), { statusCode });
}

async function result(query) {
  const { data, error } = await query;
  if (error) throw error;
  return data;
}

function quote(netPaise) {
  const taxPolicyVersion = process.env.WALLET_RECHARGE_TAX_POLICY_VERSION;
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(taxPolicyVersion || '')) throw problem('wallet_tax_unconfigured', 503);
  return {
    ...rechargeQuote(netPaise), taxPolicyVersion, consentVersion: CONSENT_VERSION, registrationAmountPaise: REGISTRATION_AMOUNT_PAISE,
    method: 'upi', frequency: PROVIDER_FREQUENCY, mandateDurationDays: 90, checkoutDurationMinutes: 60
  };
}

function unix(iso) {
  return Date.parse(iso) / 1000;
}

function receipt(consentId) {
  return 'wr_' + consentId.toLowerCase().replaceAll('-', '');
}

async function ownerSubscription(db, { brandId, userId }) {
  const subscription = await result(db.from('billing_subscriptions')
    .select('id,currency,paid_until,review_required,renewal_charge_review_required,subscription_refund_review_required')
    .eq('brand_id', brandId).eq('owner_user_id', userId).maybeSingle());
  if (!subscription) throw problem('wallet_mandate_not_found', 404);
  return subscription;
}

async function readRegistration(db, { brandId, userId, consentId }) {
  const consent = await result(db.from('ai_wallet_auto_topup_consents')
    .select('id,brand_id,owner_user_id,threshold_paise,total_paise,cycle_cap_paise,currency,disabled_at,verified_at,provider_expires_at,provider_customer_id,provider_token_id,provider_revocation_requested_at,provider_revoked_at')
    .eq('id', consentId).eq('brand_id', brandId).eq('owner_user_id', userId).maybeSingle());
  if (!consent) throw problem('wallet_mandate_not_found', 404);

  // Revalidate current ownership as well as the immutable consent owner.
  await ownerSubscription(db, { brandId, userId });
  const registration = await result(db.from('ai_wallet_auto_topup_registrations').select('*')
    .eq('consent_id', consentId).maybeSingle());
  if (!registration) throw problem('wallet_mandate_not_found', 404);
  return { consent, registration };
}

async function current(input, { db } = dependencies(input.brandId)) {
  const subscription = await ownerSubscription(db, input);
  const { brandId, userId } = input;
  const [latest, pending, last, refund, setupBlock] = await Promise.all([
    result(db.from('ai_wallet_auto_topup_consents')
      .select(CONSENT_SUMMARY)
      .eq('brand_id', brandId).eq('owner_user_id', userId).eq('subscription_id', subscription.id)
      .order('disabled_at', { ascending: false, nullsFirst: true }).order('consented_at', { ascending: false })
      .limit(1).maybeSingle()),
    result(db.from('ai_wallet_auto_topup_reservations').select('total_paise,dispatch_claimed_at,financial_review_at,recovery_review_at')
      .eq('brand_id', brandId).is('released_at', null).is('completed_at', null).limit(1).maybeSingle()),
    result(db.from('ai_wallet_auto_topup_reservations').select('net_paise,total_paise,completed_at')
      .eq('brand_id', brandId).not('completed_at', 'is', null).order('completed_at', { ascending: false }).limit(1).maybeSingle()),
    result(db.from('ai_wallet_auto_topup_reservations').select('total_paise,released_at')
      .eq('brand_id', brandId).not('uncredited_refund_payment_id', 'is', null).not('financial_resolved_at', 'is', null)
      .order('released_at', { ascending: false }).limit(1).maybeSingle()),
    result(db.rpc('wallet_auto_topup_setup_block', { p_brand: brandId, p_owner: userId, p_excluding: null }))
  ]);
  if (setupBlock === 'not_found') throw problem('wallet_mandate_not_found', 404);
  let consent = latest;
  if (setupBlock === 'earlier_mandate_revocation_unconfirmed' && (!latest || latest.disabled_at)) {
    const previous = await result(db.rpc('wallet_auto_topup_pending_mandate_revocation', {
      p_brand: brandId, p_owner: userId, p_excluding: null
    }));
    if (previous && previous !== latest?.id) {
      consent = await result(db.from('ai_wallet_auto_topup_consents').select(CONSENT_SUMMARY)
        .eq('id', previous).eq('brand_id', brandId).eq('owner_user_id', userId)
        .eq('subscription_id', subscription.id).maybeSingle()) || latest;
    }
  }
  const registration = consent && await result(db.from('ai_wallet_auto_topup_registrations')
    .select('checkout_expires_at,provider_order_id,checkout_kind,checkout_opened_at,late_payment_id,late_token_closed_at').eq('consent_id', consent.id).maybeSingle());
  const enrollmentEnabled = enabled(brandId);
  const now = Date.now();
  let status = 'off';
  if (consent) {
    if (registration?.late_token_closed_at) status = 'disabled';
    else if (registration?.late_payment_id) status = 'late_revocation_pending';
    else if (consent.disabled_at) status = 'disabled';
    else if (consent.verified_at) status = Date.parse(consent.provider_expires_at) > now ? 'authorized' : 'expired';
    else if (registration && Date.parse(registration.checkout_expires_at) <= now) status = 'expired';
    else status = registration?.provider_order_id ? 'awaiting_authorization' : 'creation_unconfirmed';
  }
  return {
    canRegister: enrollmentEnabled && setupBlock === null,
    ...(!enrollmentEnabled ? { enrollmentPaused: true } : {}),
    ...(setupBlock ? { setupBlock } : {}),
    consent: consent ? {
      consentId: consent.id, status, thresholdPaise: Number(consent.threshold_paise), netPaise: Number(consent.net_paise),
      taxPaise: Number(consent.tax_paise), totalPaise: Number(consent.total_paise), cycleCapPaise: Number(consent.cycle_cap_paise),
      checkoutExpiresAt: registration?.checkout_expires_at ?? null, verifiedExpiresAt: consent.provider_expires_at,
      ...(registration?.checkout_kind === 'standard_checkout' ? { checkoutKind: registration.checkout_kind } : {}),
      ...(status === 'awaiting_authorization' && registration?.checkout_kind === 'standard_checkout' &&
        !standardEnabled(brandId) ? { checkoutPaused: true } : {}),
      ...(consent.disabled_at && !consent.verified_at && registration?.checkout_kind === 'standard_checkout' &&
        !registration.late_payment_id ? { registrationCheckout: registration.checkout_opened_at ? 'unconfirmed' : 'closed' } : {}),
      ...(registration?.late_token_closed_at ? { registrationCheckout: 'closed', lateMandateClosed: true } : {}),
      ...(consent.disabled_at && consent.verified_at ? { mandateCancellation: mandateCancellation(consent) } : {})
    } : null,
    pendingDebit: pending ? {
      totalPaise: Number(pending.total_paise),
      status: pending.financial_review_at || pending.recovery_review_at ? 'review' : pending.dispatch_claimed_at ? 'submitted' : 'reserved'
    } : null,
    lastRecharge: last ? { totalPaise: Number(last.total_paise), netPaise: Number(last.net_paise), completedAt: last.completed_at } : null,
    ...(refund && (!last || Date.parse(refund.released_at) > Date.parse(last.completed_at)) ? {
      lastUncreditedRefund: { totalPaise: Number(refund.total_paise), confirmedAt: refund.released_at }
    } : {})
  };
}

function verifyProviderDetails(consent, registration, invoice, order) {
  const expectedReceipt = receipt(consent.id);
  if (!INVOICE_ID.test(invoice?.id || '') || !ORDER_ID.test(invoice.order_id || '') || !CUSTOMER_ID.test(invoice.customer_id || '') ||
    (registration.provider_invoice_id && invoice.id !== registration.provider_invoice_id) ||
    (registration.provider_order_id && invoice.order_id !== registration.provider_order_id) ||
    (registration.provider_customer_id && invoice.customer_id !== registration.provider_customer_id) ||
    invoice.type !== 'link' || invoice.receipt !== expectedReceipt || invoice.currency !== consent.currency ||
    invoice.amount !== REGISTRATION_AMOUNT_PAISE || invoice.expire_by !== unix(registration.checkout_expires_at) ||
    order?.id !== invoice.order_id || order.receipt !== expectedReceipt || order.amount !== REGISTRATION_AMOUNT_PAISE ||
    order.currency !== consent.currency || order.token?.method !== 'upi' ||
    order.token.max_amount !== Number(consent.total_paise) || order.token.frequency !== PROVIDER_FREQUENCY ||
    order.token.expire_at !== unix(registration.mandate_expires_at)) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
}

function checkoutUrl(invoice) {
  let url;
  try { url = new URL(invoice.short_url); } catch { throw problem('wallet_mandate_provider_evidence_mismatch'); }
  if (url.origin !== 'https://rzp.io' || url.username || url.password || !/^\/(?:rzp|i)\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  return url.href;
}

function freshRegistrationStatus(consent, registration) {
  return { consentId: consent.id, checkoutExpiresAt: registration.checkout_expires_at, verifiedExpiresAt: consent.provider_expires_at };
}

function checkoutWasNeverAttempted(invoice, order) {
  return invoice.payment_id === null && invoice.amount_paid === 0 &&
    order.status === 'created' && order.attempts === 0 && order.amount_paid === 0 &&
    order.amount_due === REGISTRATION_AMOUNT_PAISE;
}

async function closeDisabledCheckout(input, deps, consent, registration) {
  const { db, gateway } = deps;
  if (consent.verified_at || registration.provider_cancelled_at) return 'closed';
  if (!registration.provider_invoice_id) return 'unconfirmed';

  let [invoice, order] = await Promise.all([
    gateway.invoice(registration.provider_invoice_id), gateway.order(registration.provider_order_id)
  ]);
  verifyProviderDetails(consent, registration, invoice, order);
  if (invoice.status === 'issued' && checkoutWasNeverAttempted(invoice, order)) {
    try {
      await gateway.cancelWalletRegistrationInvoice(invoice.id);
    } catch {
      // A lost response can still represent a completed cancellation.
    }
    [invoice, order] = await Promise.all([
      gateway.invoice(registration.provider_invoice_id), gateway.order(registration.provider_order_id)
    ]);
    verifyProviderDetails(consent, registration, invoice, order);
  }
  if (invoice.status !== 'cancelled' || !checkoutWasNeverAttempted(invoice, order) ||
      !Number.isSafeInteger(invoice.cancelled_at) || invoice.cancelled_at < unix(registration.created_at) ||
      invoice.cancelled_at > Date.now() / 1000) return 'unconfirmed';

  const outcome = await result(db.rpc('record_wallet_auto_topup_registration_cancellation', {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId, p_invoice: invoice.id, p_order: order.id,
    p_customer: invoice.customer_id, p_cancelled_at: new Date(invoice.cancelled_at * 1000).toISOString()
  }));
  return outcome === 'closed' || outcome === 'already_closed' ? 'closed' : 'unconfirmed';
}

function mandateCancellation(consent) {
  if (consent.provider_revoked_at) return 'confirmed';
  return consent.provider_revocation_requested_at ? 'pending' : 'unconfirmed';
}

async function readVerifiedTokenState(gateway, consent, registration) {
  const customerId = consent.provider_customer_id;
  const tokenId = consent.provider_token_id;
  if (!CUSTOMER_ID.test(customerId || '') || !TOKEN_ID.test(tokenId || '') || registration.provider_customer_id !== customerId) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }

  const matches = (await gateway.customerTokens(customerId)).filter(token => token?.id === tokenId);
  if (!matches.length) return null;
  if (matches.length !== 1 || matches[0].method !== 'upi' || matches[0].recurring !== true) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  return matches[0].recurring_details?.status;
}

function recordMandateRevocation(db, input, consent, providerCancelled) {
  return result(db.rpc('reconcile_wallet_mandate_revocation', {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId,
    p_customer: consent.provider_customer_id, p_token: consent.provider_token_id, p_provider_cancelled: providerCancelled
  }));
}

async function confirmMandateRevocation(db, input, consent) {
  const outcome = await recordMandateRevocation(db, input, consent, true);
  if (outcome !== 'confirmed') throw problem('wallet_mandate_write_unconfirmed', 503);
  return outcome;
}

async function revokeVerifiedMandate(input, { db, gateway }, consent, registration) {
  if (consent.provider_revoked_at) return 'confirmed';
  const readState = () => readVerifiedTokenState(gateway, consent, registration);
  const state = await readState();
  if (state === 'cancelled') return confirmMandateRevocation(db, input, consent);
  if (state === 'cancellation_initiated') return 'pending';
  if (!['initiated', 'confirmed', 'paused'].includes(state)) return 'unconfirmed';
  const claim = await recordMandateRevocation(db, input, consent, false);
  if (claim !== 'claimed') return claim;
  try {
    await gateway.cancelWalletMandate(consent.provider_customer_id, consent.provider_token_id);
  } catch {
    // Read back independently even after a lost response.
  }
  return await readState() === 'cancelled' ? confirmMandateRevocation(db, input, consent) : 'pending';
}

async function reconcileCancelledLateToken(tokenId, brandId, { db, gateway }) {
  const match = await result(db.from('ai_wallet_auto_topup_registrations')
    .select('consent_id,ai_wallet_auto_topup_consents!inner(owner_user_id)')
    .eq('late_token_id', tokenId).eq('ai_wallet_auto_topup_consents.brand_id', brandId).maybeSingle());
  if (!match) return 'unmatched';
  const input = { brandId, userId: match.ai_wallet_auto_topup_consents.owner_user_id, consentId: match.consent_id };
  const { consent, registration } = await readRegistration(db, input);
  if (consent.verified_at || registration.checkout_kind !== 'standard_checkout' ||
    !PAYMENT_ID.test(registration.late_payment_id || '') || registration.late_token_id !== tokenId) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  if (registration.late_token_closed_at) return 'confirmed';
  const status = await standard.inspect({
    ...input, expectedPaymentId: registration.late_payment_id
  }, consent, registration, { db, gateway, cancelledTokenId: tokenId });
  return status.lateMandateClosed ? 'confirmed' : 'pending';
}

async function reconcileCancelledToken(tokenId, env = process.env, scopedDependencies = dependencies) {
  if (!TOKEN_ID.test(tokenId || '')) throw problem('wallet_mandate_provider_evidence_mismatch', 400);
  const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
  if (!managementEnabled(brandId, env)) return 'unmatched';
  const { db, gateway } = scopedDependencies(brandId);
  const match = await result(db.from('ai_wallet_auto_topup_consents')
    .select('id,owner_user_id').eq('brand_id', brandId).eq('provider_token_id', tokenId).maybeSingle());
  if (!match) return reconcileCancelledLateToken(tokenId, brandId, { db, gateway });
  const input = { brandId, userId: match.owner_user_id, consentId: match.id };
  const { consent, registration } = await readRegistration(db, input);
  if (!consent.verified_at || consent.provider_token_id !== tokenId) throw problem('wallet_mandate_provider_evidence_mismatch');
  if (consent.provider_revoked_at) return 'confirmed';
  if (await readVerifiedTokenState(gateway, consent, registration) !== 'cancelled') return 'pending';
  return confirmMandateRevocation(db, input, consent);
}

async function reconcileVerifiedMandate(input, deps) {
  const { db, gateway } = deps;
  const { consent, registration } = await readRegistration(db, input);
  if (!consent.verified_at || consent.provider_revoked_at || Date.parse(consent.provider_expires_at) <= Date.now()) {
    return 'unchanged';
  }
  if (consent.disabled_at) {
    const state = await revokeVerifiedMandate(input, deps, consent, registration);
    return state === 'unconfirmed' ? 'pending' : state;
  }
  const state = await readVerifiedTokenState(gateway, consent, registration);
  if (state === 'cancelled') return confirmMandateRevocation(db, input, consent);
  return state === 'confirmed' || state === 'paused' ? 'unchanged' : 'pending';
}

async function disabledStatus(input, deps, consent, registration) {
  const base = freshRegistrationStatus(consent, registration);
  if (consent.verified_at) {
    let revocation = mandateCancellation(consent);
    try { revocation = await revokeVerifiedMandate(input, deps, consent, registration); } catch {}
    return { ...base, status: 'disabled', mandateCancellation: revocation };
  }
  if (registration.checkout_kind === 'standard_checkout') {
    let state;
    try { state = await standard.inspect(input, consent, registration, deps); } catch {}
    return { ...base, status: registration.late_payment_id ? 'late_revocation_pending' : 'disabled',
      registrationCheckout: registration.checkout_opened_at ? 'unconfirmed' : 'closed', ...state };
  }
  // Local consent is already disabled even when closure cannot be read back.
  let registrationCheckout = 'unconfirmed';
  try { registrationCheckout = await closeDisabledCheckout(input, deps, consent, registration); } catch {}
  return { ...base, status: 'disabled', registrationCheckout };
}

async function disable(input, deps = dependencies(input.brandId)) {
  const { db } = deps;
  const outcome = await result(db.rpc('disable_wallet_auto_topup', {
    p_id: input.consentId, p_brand: input.brandId, p_owner: input.userId
  }));
  if (outcome !== 'disabled' && outcome !== 'already_disabled') throw problem('wallet_mandate_write_unconfirmed', 503);
  try {
    const { consent, registration } = await readRegistration(db, input);
    return await disabledStatus(input, deps, consent, registration);
  } catch {
    return { status: 'disabled', registrationCheckout: 'unconfirmed' };
  }
}

async function refresh(input, deps = dependencies(input.brandId)) {
  const { db, gateway } = deps;
  let { consent, registration } = await readRegistration(db, input);
  if (consent.disabled_at) return disabledStatus(input, deps, consent, registration);
  const base = freshRegistrationStatus(consent, registration);
  if (consent.verified_at && await readVerifiedTokenState(gateway, consent, registration) === 'cancelled') {
    return { ...base, status: 'disabled', mandateCancellation: await confirmMandateRevocation(db, input, consent) };
  }
  if (registration.checkout_kind === 'standard_checkout') {
    const checkoutEnabled = standardEnabled(input.brandId);
    if (checkoutEnabled && !registration.provider_order_id && await standard.recover(input, consent, registration, deps)) {
      ({ consent, registration } = await readRegistration(db, input));
      if (consent.disabled_at) return disabledStatus(input, deps, consent, registration);
    }
    const state = await standard.inspect(input, consent, registration, deps);
    return { ...base, checkoutKind: registration.checkout_kind, ...state,
      ...(state.status === 'awaiting_authorization' ? { checkoutPaused: !checkoutEnabled } : {}) };
  }
  if (!registration.provider_invoice_id) return { ...base, status: 'creation_unconfirmed' };

  const [invoice, order] = await Promise.all([
    gateway.invoice(registration.provider_invoice_id), gateway.order(registration.provider_order_id)
  ]);
  verifyProviderDetails(consent, registration, invoice, order);
  return verifiedRegistrationState(input, deps, consent, registration, invoice, order);
}

async function openStandardCheckout(input, deps = dependencies(input.brandId)) {
  if (!standardEnabled(input.brandId)) throw problem('wallet_mandate_unavailable', 503);
  const { consent, registration } = await readRegistration(deps.db, input);
  if (registration.checkout_kind !== 'standard_checkout') throw problem('wallet_mandate_checkout_kind_mismatch');
  if (consent.disabled_at) return disabledStatus(input, deps, consent, registration);
  return { ...freshRegistrationStatus(consent, registration), checkoutKind: registration.checkout_kind,
    ...await standard.inspect(input, consent, registration, deps, true) };
}

async function reconcileStandardCapture(orderId, paymentId, { db, gateway, deferLateRevocation, recoverLateCheckout },
  env = process.env) {
  const brandId = env.WALLET_AUTO_TOPUP_REGISTRATION_TEST_BRAND;
  if (!managementEnabled(brandId, env)) return 'unmatched';
  const registration = await result(db.from('ai_wallet_auto_topup_registrations').select('consent_id')
    .eq('checkout_kind', 'standard_checkout').eq('provider_order_id', orderId).maybeSingle());
  if (!registration) return 'unmatched';
  const consent = await result(db.from('ai_wallet_auto_topup_consents').select('owner_user_id,disabled_at,verified_at')
    .eq('id', registration.consent_id).eq('brand_id', brandId).maybeSingle());
  if (!consent) return 'unmatched';
  const input = { brandId, userId: consent.owner_user_id, consentId: registration.consent_id, expectedPaymentId: paymentId };
  if (consent.disabled_at && consent.verified_at && !recoverLateCheckout) return 'closed';
  const scoped = await readRegistration(db, input);
  if (recoverLateCheckout && (scoped.consent.verified_at || !scoped.registration.checkout_opened_at ||
      (!scoped.consent.disabled_at && !scoped.registration.late_payment_id &&
        Date.parse(scoped.registration.checkout_expires_at) > Date.now()))) {
    return 'unchanged';
  }
  const state = await standard.inspect(input, scoped.consent, scoped.registration, { db, gateway, deferLateRevocation });
  if (recoverLateCheckout) return state.lateMandateClosed ? 'confirmed' : 'pending';
  return state.status;
}

async function verifiedRegistrationState(input, { db, gateway }, consent, registration, invoice, order) {
  const base = freshRegistrationStatus(consent, registration);
  if (['expired','cancelled'].includes(invoice.status)) return { ...base, status: invoice.status };
  if (invoice.status === 'issued' && invoice.payment_id === null && invoice.amount_paid === 0) {
    if (Date.now() >= Date.parse(registration.checkout_expires_at)) return { ...base, status: 'expired' };
    if (!['created','attempted'].includes(order.status) || order.amount_paid !== 0 || order.amount_due !== REGISTRATION_AMOUNT_PAISE) {
      return { ...base, status: 'authorization_pending' };
    }
    return { ...base, status: 'awaiting_authorization',
      ...(enabled(input.brandId) ? { checkoutUrl: checkoutUrl(invoice), checkoutPaused: false } : { checkoutPaused: true }) };
  }
  if (invoice.status !== 'paid' || invoice.amount_paid !== REGISTRATION_AMOUNT_PAISE || invoice.amount_due !== 0 ||
    !PAYMENT_ID.test(invoice.payment_id || '') || !Number.isSafeInteger(invoice.paid_at) ||
    invoice.paid_at < unix(registration.created_at) || invoice.paid_at > unix(registration.checkout_expires_at)) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  if (order.status !== 'paid' || order.amount_paid !== REGISTRATION_AMOUNT_PAISE || order.amount_due !== 0) {
    return { ...base, status: 'authorization_pending' };
  }

  const payment = await gateway.payment(invoice.payment_id);
  if (payment?.id !== invoice.payment_id || payment.invoice_id !== invoice.id || payment.order_id !== order.id ||
    payment.method !== 'upi' || payment.amount !== REGISTRATION_AMOUNT_PAISE || payment.currency !== consent.currency ||
    (payment.customer_id != null && payment.customer_id !== invoice.customer_id)) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  if (['created','authorized'].includes(payment.status)) return { ...base, status: 'authorization_pending' };
  if (payment.status !== 'captured' || payment.captured !== true || payment.amount_refunded !== 0 ||
    !TOKEN_ID.test(payment.token_id || '')) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }

  const tokens = await gateway.customerTokens(invoice.customer_id);
  const matches = tokens.filter(token => token?.id === payment.token_id);
  if (matches.length === 0) return { ...base, status: 'authorization_pending' };
  if (matches.length !== 1 || matches[0].method !== 'upi') throw problem('wallet_mandate_provider_evidence_mismatch');
  const token = matches[0];
  const tokenState = token.recurring_details?.status;
  if (['paused','rejected','cancelled','cancellation_initiated'].includes(tokenState)) {
    return { ...base, status: tokenState };
  }
  if (tokenState !== 'confirmed') return { ...base, status: 'authorization_pending' };
  const expiry = token.expired_at ?? unix(registration.mandate_expires_at);
  if (token.recurring !== true || !Number.isSafeInteger(token.created_at) || token.created_at < unix(registration.created_at) ||
    !Number.isSafeInteger(expiry) || expiry > unix(registration.mandate_expires_at) ||
    (token.max_amount != null && token.max_amount !== order.token.max_amount) ||
    (token.frequency != null && token.frequency !== PROVIDER_FREQUENCY)) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  if (expiry <= Date.now() / 1000) return { ...base, status: 'expired' };
  const expiresAt = new Date(expiry * 1000).toISOString();
  const outcome = await result(db.rpc('bind_verified_wallet_auto_topup_authorization', {
    p_id: consent.id, p_brand: input.brandId, p_owner: input.userId, p_currency: consent.currency,
    p_customer: invoice.customer_id, p_token: token.id, p_registration_payment: payment.id, p_max_debit: order.token.max_amount,
    p_authorized_at: new Date(invoice.paid_at * 1000).toISOString(), p_expires_at: expiresAt
  }));
  if (outcome !== 'verified' && outcome !== 'already_verified') throw problem('wallet_mandate_write_unconfirmed', 503);
  return { ...base, status: 'authorized', verifiedExpiresAt: expiresAt };
}

async function create(input, deps = dependencies(input.brandId)) {
  const { db, gateway } = deps;
  const { consentId, userId, brandId, netPaise, thresholdPaise, cycleCapPaise, name, email, contact } = input;
  if (!enabled(brandId)) throw problem('wallet_mandate_unavailable', 503);
  if (!ID.test(consentId || '') || !Number.isSafeInteger(netPaise) || netPaise < 10000 ||
    !Number.isSafeInteger(thresholdPaise) || thresholdPaise < 0 || !Number.isSafeInteger(cycleCapPaise) || cycleCapPaise <= 0 ||
    typeof name !== 'string' || name.trim().length === 0 || name.length > 80 ||
    typeof email !== 'string' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    typeof contact !== 'string' || !/^[6-9][0-9]{9}$/.test(contact)) throw problem('wallet_mandate_input_invalid', 400);
  const price = quote(netPaise);
  if (input.consentVersion !== price.consentVersion || input.taxPolicyVersion !== price.taxPolicyVersion ||
    input.expectedTotalPaise !== price.totalPaise || input.expectedTaxBps !== price.taxBps ||
    input.registrationAmountPaise !== REGISTRATION_AMOUNT_PAISE) throw problem('wallet_mandate_quote_changed');
  if (cycleCapPaise < price.totalPaise) throw problem('wallet_mandate_cap_below_recharge', 400);

  const useStandardCheckout = standardEnabled(brandId);
  const claim = await result(db.rpc(useStandardCheckout ? 'claim_wallet_standard_checkout' : 'claim_wallet_auto_topup_registration', {
    p_id: consentId, p_brand: brandId, p_owner: userId, p_threshold: thresholdPaise, p_net: price.netPaise,
    p_tax_policy: price.taxPolicyVersion, p_tax_bps: price.taxBps, p_total: price.totalPaise, p_cycle_cap: cycleCapPaise,
    p_consent: CONSENT_VERSION
  }));
  if (claim === 'paid_cycle_required') throw problem('wallet_mandate_paid_cycle_required');
  if (claim === 'earlier_registration_unresolved') throw problem('wallet_mandate_earlier_registration_unresolved');
  if (claim === 'earlier_standard_checkout_unresolved') throw problem('wallet_mandate_earlier_standard_checkout_unresolved');
  if (claim === 'earlier_mandate_revocation_unconfirmed') throw problem('wallet_mandate_earlier_mandate_revocation_unconfirmed');
  const scope = { brandId, userId, consentId };
  if (claim === 'already_claimed' || claim === 'closed') return refresh(scope, deps);
  if (claim !== 'claimed') throw problem('wallet_mandate_claim_unconfirmed', 503);

  const { consent, registration } = await readRegistration(db, input);
  if (consent.disabled_at) return { consentId, status: 'disabled' };
  if (useStandardCheckout) {
    if (registration.checkout_kind !== 'standard_checkout') throw problem('wallet_mandate_checkout_kind_mismatch');
    await standard.bind(input, consent, registration, deps);
    return refresh(scope, deps);
  }
  const response = await gateway.createRegistrationLink({
    customer: { name: name.trim(), email, contact }, type: 'link', amount: REGISTRATION_AMOUNT_PAISE, currency: consent.currency,
    description: 'Teviq prepaid wallet Auto Top-up', receipt: receipt(consentId), expire_by: unix(registration.checkout_expires_at),
    subscription_registration: {
      method: 'upi', max_amount: price.totalPaise, frequency: PROVIDER_FREQUENCY, expire_at: unix(registration.mandate_expires_at)
    },
    email_notify: false, sms_notify: false
  });
  if (!INVOICE_ID.test(response?.id || '') || !ORDER_ID.test(response.order_id || '')) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  const [invoice, order] = await Promise.all([gateway.invoice(response.id), gateway.order(response.order_id)]);
  verifyProviderDetails(consent, registration, invoice, order);
  if (invoice.id !== response.id || invoice.order_id !== response.order_id || invoice.customer_id !== response.customer_id) {
    throw problem('wallet_mandate_provider_evidence_mismatch');
  }
  const bound = await result(db.rpc('bind_wallet_auto_topup_registration_link', {
    p_id: consentId, p_brand: brandId, p_owner: userId, p_invoice: invoice.id, p_order: order.id, p_customer: invoice.customer_id,
    p_checkout_expires_at: registration.checkout_expires_at, p_mandate_expires_at: registration.mandate_expires_at,
    p_max_amount: order.token.max_amount
  }));
  if (bound !== 'bound' && bound !== 'already_bound') throw problem('wallet_mandate_write_unconfirmed', 503);
  const latest = await readRegistration(db, input);
  if (latest.consent.disabled_at) return disabledStatus(scope, deps, latest.consent, latest.registration);
  verifyProviderDetails(latest.consent, latest.registration, invoice, order);
  return verifiedRegistrationState(input, deps, latest.consent, latest.registration, invoice, order);
}

module.exports = { enabled, managementEnabled, standardEnabled, dependencies, ownerSubscription, quote, current, create, refresh, disable,
  openStandardCheckout, reconcileStandardCapture, reconcileCancelledToken, reconcileVerifiedMandate };
