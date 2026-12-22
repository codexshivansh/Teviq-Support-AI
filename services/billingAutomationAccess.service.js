const { createClient } = require('@supabase/supabase-js');
const { configuredIndianWalletRate } = require('./walletPricing.service');

function stagedFundedUsageEnabled(env) {
  return env.NODE_ENV === 'staging' && env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' &&
    env.AI_TRIAL_METERING_ENABLED === 'true' && env.AI_WALLET_FOUNDATION_ENABLED === 'true' &&
    env.AI_FUNDED_USAGE_ENABLED === 'true';
}

function isWidgetReplayPreviewTarget(brandId, env = process.env) {
  return env.BILLING_TEST_ENABLED === 'false' && stagedFundedUsageEnabled(env) &&
    typeof brandId === 'string' && /^[a-z0-9-]{1,200}$/.test(brandId) && brandId !== 'teviq' &&
    env.WIDGET_CHAT_REPLAY_PREVIEW_TEST_BRAND === brandId;
}

function createBillingChannelCheck(db, env) {
  const stagedFundedUsage = stagedFundedUsageEnabled(env);
  return async ({ brandId, channel }, starting) => {
    const scope = { p_brand: brandId, p_channel: channel };
    if (!stagedFundedUsage) {
      const { data, error } = await db.rpc('billing_channel_allowed', scope);
      if (error) throw error;
      return data === true ? 'allowed' : 'channel_not_in_plan';
    }
    const rate = starting ? configuredIndianWalletRate(env) : null;
    if (starting && rate === null) throw new Error('Wallet price unavailable');
    const { data, error } = await db.rpc('billing_automated_channel_access', {
      ...scope, p_minimum_subpaise: starting ? Math.ceil(rate / 1_000_000) : null
    });
    if (error) throw error;
    if (!['allowed', 'channel_not_in_plan', 'insufficient_credit', 'daily_spending_cap', 'cycle_spending_cap'].includes(data)) {
      throw new Error('Invalid billing channel decision');
    }
    return data;
  };
}

function createWidgetBillingAccess(env = process.env, brandId) {
  const preview = isWidgetReplayPreviewTarget(brandId, env);
  if (!stagedFundedUsageEnabled(env) || (env.BILLING_TEST_ENABLED !== 'true' && !preview)) return null;
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) }) }
  });
  const check = createBillingChannelCheck(db, env);
  async function deliveryDeadline(scope) {
    if (preview && (scope.brandId !== brandId || scope.channel !== 'widget')) return null;
    const { data, error } = await db.rpc('funded_reply_delivery_deadline', { p_brand: scope.brandId, p_channel: scope.channel });
    if (error) throw error;
    if (data === null) return null;
    if (data === 'infinity') return preview ? null : Infinity;
    const deadline = Date.parse(data);
    if (!Number.isFinite(deadline)) throw new Error('Invalid reply deadline');
    return deadline;
  }
  return {
    async admit(scope) {
      if (preview) {
        const deadline = await deliveryDeadline(scope);
        if (deadline === null || Date.now() >= deadline) return 'channel_not_in_plan';
      }
      return check(scope, true);
    },
    deliveryDeadline
  };
}

module.exports = {
  createBillingChannelCheck, createWidgetBillingAccess, isWidgetReplayPreviewTarget, stagedFundedUsageEnabled
};
