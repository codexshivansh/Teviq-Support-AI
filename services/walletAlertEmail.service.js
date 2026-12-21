const { createHmac, randomUUID } = require('node:crypto');
const { setTimeout: setTimeoutPromise } = require('node:timers/promises');
const { createClient } = require('@supabase/supabase-js');
const { getClerkClient } = require('./clerkMetadata.service');

const STAGING_SUPABASE = 'https://eqhuiejxacgjmgrbubgw.supabase.co';
const STAGING_BILLING = 'https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app/billing';
const TEST_RECIPIENT = /^(?:(?:delivered|bounced|complained)(?:\+[a-z0-9-]{1,40})?|suppressed)@resend\.dev$/;
const ALERT_FROM_ADDRESS = 'onboarding@resend.dev';
const ALERT_FROM = `Teviq Staging <${ALERT_FROM_ADDRESS}>`;
const ALERT_SUBJECT = 'Teviq staging · AI usage alert';
const CREDIT_ALERT_SUBJECT = 'Teviq staging · Credit billing update';
const WALLET_ALERT_EVENT_TAG = 'teviq_wallet_alert';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const INCLUDED_THRESHOLDS = new Set([50, 80, 90, 95, 100]);
const CREDIT_INCLUDED_THRESHOLDS = new Set([75, 90, 100]);
const chargeDate = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const CREDIT_MESSAGES = {
  credit_daily_cap: 'An AI request reached your daily spending limit for purchased credits.',
  credit_cycle_cap: 'An AI request reached your billing-cycle spending limit for purchased credits.',
  credit_shortfall: 'An AI request needed more credits than were available.',
  credit_exhausted: 'Your available AI credits are exhausted.',
  credit_recharge_paid: 'Your manual recharge payment was verified and credits were added.',
  credit_subscription_paid: 'Your subscription payment was verified.',
  credit_renewal_paid: 'Your subscription renewal payment was verified.',
  credit_subscription_payment_failed: 'Razorpay could not collect your scheduled subscription payment.',
  credit_subscription_cancelled: 'Your subscription AutoPay cancellation was confirmed.'
};
const FUNDING_MESSAGES = {
  low_prepaid: 'Your prepaid balance fell below ₹100.',
  daily_spending_cap: 'An AI request exceeded your remaining daily prepaid limit.',
  cycle_spending_cap: 'An AI request exceeded your remaining billing-cycle prepaid limit.',
  insufficient_credit: 'An AI request needed more prepaid credit than your wallet held.'
};

function isIsolatedEmailStaging(env) {
  return env.NODE_ENV === 'staging' && env.BILLING_TEST_ENABLED === 'true' &&
    env.SUPABASE_URL?.replace(/\/$/, '') === STAGING_SUPABASE &&
    Boolean(env.SUPABASE_SERVICE_ROLE_KEY && env.CLERK_SECRET_KEY?.startsWith('sk_test_'));
}

function stagingConfig(env) {
  if (!isIsolatedEmailStaging(env) || env.BILLING_ALERT_EMAIL_STAGING_ENABLED !== 'true') return null;

  const brand = env.BILLING_ALERT_EMAIL_STAGING_BRAND_ID;
  const to = env.BILLING_ALERT_EMAIL_STAGING_TO;
  const key = env.BILLING_ALERT_RESEND_API_KEY;
  if (!brand || brand === 'teviq' || !TEST_RECIPIENT.test(to) || !key?.startsWith('re_')) return null;
  return { brand, to, key };
}

function emailBody(alert, to, terms) {
  let reminder;
  if (alert.kind === 'credit_trial_conversion' && terms?.currency === 'INR' &&
      Number.isSafeInteger(terms.amountMinor) && terms.amountMinor > 0 && Number.isFinite(Date.parse(terms.chargeAt))) {
    reminder = `Your first Teviq subscription payment of ${rupees.format(terms.amountMinor / 100)} is scheduled for ${chargeDate.format(new Date(terms.chargeAt))} IST.`;
  }
  const creditMessage = alert.kind === 'credit_included_usage' && CREDIT_INCLUDED_THRESHOLDS.has(alert.threshold_percent)
    ? `You used ${alert.threshold_percent}% of your included credits in this period.`
    : reminder || (Object.hasOwn(CREDIT_MESSAGES, alert.kind) && CREDIT_MESSAGES[alert.kind]);
  const message = creditMessage || (alert.kind === 'included_usage' && INCLUDED_THRESHOLDS.has(alert.threshold_percent)
    ? `You reached ${alert.threshold_percent}% of the included credits in your current cycle.`
    : Object.hasOwn(FUNDING_MESSAGES, alert.kind) && FUNDING_MESSAGES[alert.kind]);
  if (!message) return null;
  return {
    from: ALERT_FROM,
    to: [to],
    subject: creditMessage ? CREDIT_ALERT_SUBJECT : ALERT_SUBJECT,
    text: `${message}\n\nOpen staging billing to see current status and available actions.\n${STAGING_BILLING}`
  };
}

async function sendTestEmail({ key, alertId, body, request = fetch, idempotencyKey = `teviq-staging-wallet-alert/${alertId}` }) {
  let response;
  try {
    response = await request('https://api.resend.com/emails', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify(body)
    });
    if (response.ok) {
      const { id } = await response.json();
      if (UUID.test(id)) return { status: 'accepted', providerId: id };
    } else if (![408, 409, 429].includes(response.status) && response.status < 500) {
      return { status: 'needs_review', error: 'provider_rejected' };
    }
  } catch {
    // Reuse the durable fence and the same provider key after an ambiguous send.
  }
  return { status: 'queued', error: 'provider_uncertain' };
}

function createEmailWorker({ db, clerk, config, send = sendTestEmail, now = Date.now, report = console.error }) {
  let running = false;
  async function rpc(name, args) {
    const { data, error } = await db.rpc(name, args);
    if (error) throw new Error('wallet_alert_email_store_unavailable');
    return data;
  }

  async function deliver(alert, lease) {
    const target = { p_alert: alert.alert_id, p_lease: lease };
    async function finish({ status, providerId = null, error = null }) {
      const saved = await rpc('finish_wallet_alert_email', {
        ...target, p_status: status, p_provider_id: providerId, p_error: error
      });
      if (!saved || status === 'needs_review') report('[wallet-alert-email] Delivery requires review');
    }

    if (alert.brand_id !== config.brand || !alert.owner_user_id) {
      return finish({ status: 'needs_review', error: 'recipient_unverified' });
    }
    const terms = alert.kind === 'credit_trial_conversion'
      ? await rpc('read_credit_trial_notice_terms', target) : null;
    const body = emailBody(alert, config.to, terms);
    if (!body) return finish({ status: 'needs_review',
      error: alert.kind === 'credit_trial_conversion' ? 'recipient_or_payload_changed' : 'recipient_unverified' });
    let user;
    try {
      const timeout = new AbortController();
      try {
        user = await Promise.race([
          clerk.users.getUser(alert.owner_user_id),
          setTimeoutPromise(8000, null, { signal: timeout.signal, ref: false }).then(() => {
            throw new Error('wallet_alert_recipient_lookup_timed_out');
          })
        ]);
      } finally {
        timeout.abort();
      }
    } catch {
      return finish({ status: 'queued', error: 'lookup_unavailable' });
    }
    const email = user.emailAddresses?.find(candidate => candidate.id === user.primaryEmailAddressId);
    if (user.id !== alert.owner_user_id || user.banned || user.locked ||
        email?.verification?.status !== 'verified' || !email.emailAddress) {
      return finish({ status: 'needs_review', error: 'recipient_unverified' });
    }

    const taggedBody = { ...body, tags: [{ name: WALLET_ALERT_EVENT_TAG, value: alert.alert_id }] };
    const fingerprint = message => createHmac('sha256', config.key)
      .update(JSON.stringify([user.id, email.id, email.emailAddress, message])).digest('hex');
    const preparation = await rpc('prepare_tagged_wallet_alert_delivery', {
      ...target, p_owner: user.id, p_fingerprint: fingerprint(taggedBody),
      p_legacy_fingerprint: fingerprint(body), p_recipient: config.to
    });
    if (preparation === 'skipped' || preparation === 'deferred') return;
    if (preparation === 'needs_review') return report('[wallet-alert-email] Delivery requires review');
    if (!['prepared_tagged', 'prepared_legacy'].includes(preparation)) {
      return finish({ status: 'needs_review', error: 'recipient_or_payload_changed' });
    }
    const deadline = Date.parse(alert.expires_at);
    if (!Number.isFinite(deadline) || deadline <= now()) {
      return finish({ status: 'needs_review', error: 'send_window_expired' });
    }

    return finish(await send({ key: config.key, alertId: alert.alert_id,
      body: preparation === 'prepared_tagged' ? taggedBody : body }));
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      for (let i = 0; i < 5; i++) {
        const lease = randomUUID();
        const [alert] = await rpc('claim_wallet_alert_email', { p_brand: config.brand, p_lease: lease });
        if (!alert) break;
        await deliver(alert, lease);
      }
    } catch {
      report('[wallet-alert-email] Worker could not finish processing; lease recovery is available');
    } finally {
      running = false;
    }
  }

  return { drain };
}

function startWalletAlertEmailWorker() {
  const config = stagingConfig(process.env);
  if (!config) return () => {};
  const db = createClient(STAGING_SUPABASE, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const worker = createEmailWorker({ db, clerk: getClerkClient(), config });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 60000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { stagingConfig, isIsolatedEmailStaging, sendTestEmail, createEmailWorker, startWalletAlertEmailWorker,
  ALERT_FROM, ALERT_FROM_ADDRESS, ALERT_SUBJECT, CREDIT_ALERT_SUBJECT, WALLET_ALERT_EVENT_TAG, TEST_RECIPIENT };
