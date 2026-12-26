const assert = require('node:assert/strict');
const { analytics, dates } = require('../services/walletAnalytics.service');

const query = { brandId: 'wallet-a', userId: 'owner-a', from: '2026-12-06', to: '2026-12-07' };
const report = {
  estimatedProviderCost: 'private',
  from: query.from, to: query.to, totalTokens: '120', completedRequests: 1, pendingRequests: 0,
  funding: { includedTokens: '50', prepaidTokens: '70', unclassifiedTokens: '0', creditSpentSubpaise: '9007199254740993' },
  channels: { widget: '0', whatsapp: '120', instagram: '0', unattributed: '0' },
  daily: [{ day: query.from, tokens: '120' }]
};
const customerReport = {
  from: query.from, to: query.to, consumedCredits: '0.12',
  funding: { includedCredits: '0.05', prepaidCredits: '0.07', unclassifiedCredits: '0', creditSpentSubpaise: '9007199254740993' },
  channels: { widget: '0', whatsapp: '0.12', instagram: '0', unattributed: '0' },
  daily: [{ day: query.from, credits: '0.12' }]
};

function fixture({ teamScope = false, payload = report, failure = null } = {}) {
  const calls = [];
  return { calls, db: {
    async rpc(name, args) {
      calls.push(name);
      if (name === 'workspace_team_role') {
        assert.deepEqual(args, { p_brand_id: query.brandId, p_user_id: query.userId });
        return { data: 'owner', error: null };
      }
      assert.equal(name, 'read_wallet_usage_analytics');
      assert.deepEqual(args, {
        p_brand: query.brandId, p_actor: query.userId, p_from: query.from, p_to: query.to, p_team_scope: teamScope
      });
      return { data: payload, error: failure };
    }
  } };
}

(async () => {
  process.env.NODE_ENV = 'test';
  delete process.env.WORKSPACE_TEAM_STAGING_ENABLED;
  const legacy = fixture();
  assert.throws(() => dates('2026-02-30', '2026-03-01'), /invalid_date_range/);
  assert.throws(() => dates('2026-01-01', '2026-05-01'), /invalid_date_range/);
  await assert.rejects(analytics({ ...query, to: '2026-12-05' }, legacy), /invalid_date_range/);
  assert.deepEqual(legacy.calls, []);
  assert.deepEqual(await analytics(query, legacy), customerReport);
  assert.deepEqual(legacy.calls, ['read_wallet_usage_analytics']);
  await assert.rejects(analytics(query, fixture({ payload: null })), /subscription_not_found/);
  const error = new Error('inconsistent_funded_usage');
  await assert.rejects(analytics(query, fixture({ failure: error })), candidate => candidate === error);

  process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
  const team = fixture({ teamScope: true });
  assert.deepEqual(await analytics(query, team), customerReport);
  assert.deepEqual(team.calls, ['read_wallet_usage_analytics', 'workspace_team_role']);
  console.log('PASS wallet analytics RPC parameters, legacy and Team scope, exact amounts, range and failure propagation');
})().catch(error => { console.error(error); process.exitCode = 1; });
