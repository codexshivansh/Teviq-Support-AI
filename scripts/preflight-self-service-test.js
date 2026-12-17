const { createHmac } = require('node:crypto');
const { isBillingTestDatabaseConfigured } = require('../config/env');
const { plans } = require('../services/billingCatalog.service');
const { createClient } = require('@supabase/supabase-js');
const { createSubscriptionGateway } = require('../services/subscriptionGateway.service');
const { LINK_EVENTS } = require('../services/paidUpgradeWebhook.service');
const { DISPUTE_EVENTS } = require('../services/paidUpgradeFinancialReview.service');

const REQUIRED_SCHEMA = [
  ['client_workspace_owners', 'owner_user_id,brand_id'],
  ['workspace_setup_progress', 'brand_id,playground_confirmed_at,widget_installed_at,live_message_confirmed_at'],
  ['chat_logs', 'brand_id,channel,source,is_fallback,escalated,reply,created_at'],
  ['billing_subscriptions', 'id,brand_id,provider_subscription_id,provider_start_at,access_started_at,trial_ends_at,retry_required,attempt_no,review_required'],
  ['billing_subscription_attempt_archive', 'subscription_id,attempt_no,provider_subscription_id,trial_ends_at,closed_at'],
  ['billing_subscription_payments', 'subscription_id,payment_id,invoice_id,provider_subscription_id,amount_paise,period_start,period_end'],
  ['billing_mandate_replacements', 'id,subscription_id,old_provider_subscription_id,provider_subscription_id,scheduled_start_at,consent_version,cancel_requested_at,activated_at,closed_at,last_checked_at'],
  ['billing_issue_actions', 'subscription_id,reason,action,operator_user_id,provider_evidence']
];

function origin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') return null;
    return url.origin;
  } catch { return null; }
}

const PRODUCTION_ORIGINS = new Set([
  'https://teviq.in',
  'https://www.teviq.in',
  'https://dashboard.teviq.in',
  'https://teviq-support-ai-dashboard-ph9p.vercel.app',
  'https://teviq-support-ai-backend.onrender.com'
]);
function checkTestRelease(env) {
  const failures = [];
  if (!['test', 'development', 'staging'].includes(env.NODE_ENV)) failures.push('NODE_ENV must be an explicit non-production value');
  if (env.BILLING_TEST_ENABLED !== 'true') failures.push('BILLING_TEST_ENABLED must be true');
  if (env.AI_TRIAL_METERING_ENABLED !== 'true') failures.push('AI_TRIAL_METERING_ENABLED must be true');
  if (env.ENABLE_DEMO_LOGIN !== 'false') failures.push('ENABLE_DEMO_LOGIN must be false');
  if (!/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '')) failures.push('Razorpay key must be a test key');
  for (const key of ['RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET', 'CLERK_SECRET_KEY', 'SUPABASE_SERVICE_ROLE_KEY', 'INTERNAL_CRON_SECRET']) {
    if (!env[key]) failures.push(`${key} is required`);
  }
  if (env.CLERK_SECRET_KEY && !env.CLERK_SECRET_KEY.startsWith('sk_test_')) failures.push('Clerk key must be a test key');

  if (!isBillingTestDatabaseConfigured(env)) {
    failures.push('Supabase URL must match the declared isolated test project and differ from production');
  }

  const backend = origin(env.ISOLATED_TEST_BACKEND_URL);
  const dashboard = origin(env.ISOLATED_TEST_DASHBOARD_URL);
  const site = origin(env.ISOLATED_TEST_SITE_URL);
  if (!backend || !dashboard || !site || new Set([backend, dashboard, site]).size !== 3) {
    failures.push('Distinct HTTPS test backend, dashboard and site origins are required');
  }
  if ([backend, dashboard, site].some(value => PRODUCTION_ORIGINS.has(value))) {
    failures.push('Test service origins must not use a known Teviq production service');
  }
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(value => value.trim());
  if (!dashboard || !site || !allowed.includes(dashboard) || !allowed.includes(site)) {
    failures.push('ALLOWED_ORIGINS must include both isolated test frontends');
  }

  if (allowed.some(value => PRODUCTION_ORIGINS.has(origin(value)))) {
    failures.push('ALLOWED_ORIGINS must exclude known Teviq production services');
  }

  let configuredPlans;
  try { configuredPlans = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS || ''); }
  catch { configuredPlans = null; }
  if (!configuredPlans || typeof configuredPlans !== 'object' || Array.isArray(configuredPlans) ||
      plans.some(plan => !/^plan_[A-Za-z0-9]+$/.test(configuredPlans[plan.id] || ''))) {
    failures.push('All catalog plans need test provider plan IDs');
  }
  return failures;
}

async function checkTestSchema(db) {
  const failures = [];
  for (const [table, columns] of REQUIRED_SCHEMA) {
    const { error } = await db.from(table).select(columns).limit(0);
    if (error) failures.push(`Isolated database is missing ${table} or required columns`);
  }
  return failures;
}

async function checkTestPlans(env, gateway) {
  const failures = [];
  const configured = JSON.parse(env.RAZORPAY_TEST_PLAN_IDS);
  for (const plan of plans) {
    try {
      const remote = await gateway.plan(configured[plan.id]);
      if (remote.id !== configured[plan.id] || remote.period !== 'monthly' || remote.interval !== 1 ||
          remote.item?.amount !== plan.amount_paise || remote.item?.currency !== plan.currency) {
        failures.push(`${plan.name} test provider plan does not match catalog amount and monthly cycle`);
      }
    } catch {
      failures.push(`${plan.name} test provider plan could not be verified`);
    }
  }
  return failures;
}

async function checkUpgradeWebhookEvents(env, gateway) {
  if (env.BILLING_TEST_PAID_UPGRADE_ENABLED !== 'true') return [];
  const backend = origin(env.ISOLATED_TEST_BACKEND_URL);
  if (!backend || PRODUCTION_ORIGINS.has(backend) || !/^rzp_test_[A-Za-z0-9]+$/.test(env.RAZORPAY_KEY_ID || '')) {
    return ['Upgrade webhook event check requires a test key and an isolated backend'];
  }

  const endpoint = new URL('/api/billing-webhook', backend).href;
  const events = ['subscription.authenticated', ...LINK_EVENTS, 'refund.processed', ...DISPUTE_EVENTS];
  try {
    const { count, items } = await gateway.listWebhooks();
    if (!Array.isArray(items) || count !== items.length || items.length >= 100) {
      return ['Razorpay Test Mode webhook list is incomplete'];
    }
    const hooks = items.filter(hook => hook.url === endpoint && hook.active === true);
    if (hooks.length !== 1 || hooks[0].secret_exists !== true) {
      return ['Expected one active, signed Razorpay Test Mode webhook for the isolated billing endpoint'];
    }
    return events.filter(event => hooks[0].events?.[event] !== true)
      .map(event => `Razorpay Test Mode billing webhook is missing ${event}`);
  } catch {
    return ['Razorpay Test Mode webhook subscriptions could not be verified'];
  }
}

async function checkHostedBackend(env, request = fetch) {
  const backend = origin(env.ISOLATED_TEST_BACKEND_URL);
  const dashboard = origin(env.ISOLATED_TEST_DASHBOARD_URL);
  if (!backend || !dashboard || PRODUCTION_ORIGINS.has(backend) || PRODUCTION_ORIGINS.has(dashboard)) {
    return ['Hosted backend check requires isolated test origins'];
  }

  const failures = [];
  try {
    const health = await request(new URL('/health', backend), {
      redirect: 'error',
      headers: { Origin: dashboard },
      signal: AbortSignal.timeout(8000)
    });
    const status = await health.json();
    if (!health.ok || status.ok !== true || status.service !== 'teviq-support-ai-backend' ||
        !['test', 'development', 'staging'].includes(status.environment)) {
      failures.push('Hosted backend health did not identify a running Teviq test service');
    }
    if (health.headers.get('access-control-allow-origin') !== dashboard) {
      failures.push('Hosted backend did not allow the isolated dashboard origin');
    }
  } catch {
    failures.push('Hosted backend health could not be verified');
  }
  return failures;
}

async function checkHostedWebhook(env, request = fetch) {
  const backend = origin(env.ISOLATED_TEST_BACKEND_URL);
  const secret = env.RAZORPAY_WEBHOOK_SECRET;
  if (!backend || PRODUCTION_ORIGINS.has(backend) || !secret) {
    return ['Hosted webhook check requires the isolated backend and its signing secret'];
  }
  // An unknown event is acknowledged after signature verification, without
  // touching a payment, subscription, or customer record.
  const body = JSON.stringify({ event: 'teviq_preflight' });
  const send = headers => request(new URL('/api/billing-webhook', backend), {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(8000)
  });
  try {
    if ((await send({})).status !== 401) return ['Hosted webhook did not reject an unsigned event'];
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    if ((await send({ 'x-razorpay-signature': signature })).status !== 200) {
      return ['Hosted webhook did not accept the signed preflight event'];
    }
    return [];
  } catch {
    return ['Hosted webhook could not be verified'];
  }
}

async function checkHostedWidget(env, request = fetch) {
  const site = origin(env.ISOLATED_TEST_SITE_URL);
  if (!site || PRODUCTION_ORIGINS.has(site)) return ['Hosted widget check requires an isolated test site'];
  try {
    const asset = await request(new URL('/widget-v1.4.0.js', site), {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(8000)
    });
    const type = asset.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (asset.status === 200 && ['application/javascript', 'text/javascript', 'application/x-javascript'].includes(type)) {
      return [];
    }
  } catch {
    return ['Hosted widget asset could not be reached on the isolated site'];
  }
  return ['Isolated site did not serve widget-v1.4.0.js as JavaScript'];
}

if (require.main === module) {
  require('dotenv').config({ quiet: true });
  (async () => {
    const failures = checkTestRelease(process.env);
    if (!failures.length) {
      const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        global: { fetch: (input, options = {}) => fetch(input, { ...options, signal: AbortSignal.timeout(8000) }) }
      });
      const gateway = createSubscriptionGateway({
        keyId: process.env.RAZORPAY_KEY_ID, keySecret: process.env.RAZORPAY_KEY_SECRET
      });
      const checks = await Promise.all([
        checkHostedBackend(process.env),
        checkHostedWidget(process.env),
        checkHostedWebhook(process.env),
        checkTestSchema(db),
        checkTestPlans(process.env, gateway),
        checkUpgradeWebhookEvents(process.env, gateway)
      ]);
      failures.push(...checks.flat());
    }
    if (failures.length) {
      console.error(`Self-service test preflight failed (${failures.length} checks):`);
      for (const failure of failures) console.error(`- ${failure}`);
      process.exitCode = 1;
    } else {
      console.log('Self-service test configuration, hosted backend health, hosted widget asset, webhook signature check, required database columns and provider plan definitions passed. Mandate behavior, RPC permissions and full browser journey still require separate verification.');
      if (process.env.BILLING_TEST_PAID_UPGRADE_ENABLED === 'true') {
        console.log('Razorpay Test Mode upgrade webhook subscriptions passed. Provider delivery is verified separately.');
      }
    }
  })().catch(() => { console.error('Self-service test preflight could not verify the isolated test setup.'); process.exitCode = 1; });
}

module.exports = {
  checkTestRelease, checkTestSchema, checkTestPlans, checkHostedBackend,
  checkHostedWidget, checkHostedWebhook, checkUpgradeWebhookEvents
};
