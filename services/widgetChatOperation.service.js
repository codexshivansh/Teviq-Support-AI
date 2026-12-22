const { createClient } = require('@supabase/supabase-js');
const { creditOfferEnabled } = require('./creditBillingCatalog.service');
const { fingerprintWidgetRequest } = require('./widgetSession.service');
const { isWidgetReplayPreviewTarget, stagedFundedUsageEnabled } = require('./billingAutomationAccess.service');
const { isBillingTestDatabaseConfigured } = require('../config/env');

function widgetReplayEnabled(env = process.env, brandId) {
  return env.WIDGET_CHAT_REPLAY_TEST_ENABLED === 'true' && env.WIDGET_CHAT_REPLAY_CLEANUP_TEST_ENABLED === 'true' &&
    env.CREDIT_USAGE_ATTRIBUTION_TEST_ENABLED === 'true' &&
    (env.BILLING_TEST_ENABLED === 'true' || isWidgetReplayPreviewTarget(brandId, env)) &&
    creditOfferEnabled(env) && stagedFundedUsageEnabled(env);
}

function widgetReplayCleanupEnabled(env = process.env) {
  return env.WIDGET_CHAT_REPLAY_CLEANUP_TEST_ENABLED === 'true' && env.NODE_ENV === 'staging' &&
    env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' && isBillingTestDatabaseConfigured(env);
}

function createWidgetChatOperations(env = process.env) {
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) }) }
  });
  async function call(operation, args) {
    const { data, error } = await db.rpc(operation, args);
    if (error) throw new Error('Widget request state unavailable', { cause: error });
    return data;
  }
  return {
    claim: ({ brandId, session, requestId, message, context }) => call('claim_widget_chat_operation', {
      p_brand: brandId, p_customer: session.customerId, p_request: requestId,
      p_fingerprint: fingerprintWidgetRequest(message, context), p_expires_at: session.expiresAt
    }),
    finish: ({ id, brandId, customerId, status, body }) => call('finish_widget_chat_operation', {
      p_id: id, p_brand: brandId, p_customer: customerId, p_response: body, p_status: status
    }),
    purge: () => call('purge_expired_widget_chat_operations')
  };
}

module.exports = { widgetReplayEnabled, widgetReplayCleanupEnabled, createWidgetChatOperations };
