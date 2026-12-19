const { createClient } = require('@supabase/supabase-js');
const { configuredIndianWalletRate } = require('./walletPricing.service');

function stagedFundedUsageEnabled(env) {
  return env.NODE_ENV === 'staging' && env.SUPABASE_URL === 'https://eqhuiejxacgjmgrbubgw.supabase.co' &&
    env.AI_TRIAL_METERING_ENABLED === 'true' && env.AI_WALLET_FOUNDATION_ENABLED === 'true' &&
    env.AI_FUNDED_USAGE_ENABLED === 'true';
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

function createWidgetBillingAccess(env = process.env) {
  if (env.BILLING_TEST_ENABLED !== 'true' || !stagedFundedUsageEnabled(env)) return null;
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(5000) }) }
  });
  const check = createBillingChannelCheck(db, env);
  return {
    admit: scope => check(scope, true),
    async deliveryDeadline({ brandId, channel }) {
      const { data, error } = await db.rpc('funded_reply_delivery_deadline', { p_brand: brandId, p_channel: channel });
      if (error) throw error;
      if (data === null) return null;
      if (data === 'infinity') return Infinity;
      const deadline = Date.parse(data);
      if (!Number.isFinite(deadline)) throw new Error('Invalid reply deadline');
      return deadline;
    }
  };
}

module.exports = { createBillingChannelCheck, createWidgetBillingAccess, stagedFundedUsageEnabled };
