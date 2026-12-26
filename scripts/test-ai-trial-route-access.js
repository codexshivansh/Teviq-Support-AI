const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

function stub(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

let analyticsGranted = true;
let saves = 0;
let sharedReads = 0;
let sharedAllowed = true;
let legacyRole = 'teviq_admin';
stub('@supabase/supabase-js', {
  createClient: () => ({
    async rpc(name, args) {
      assert.equal(name, 'workspace_team_read_allowed');
      assert.equal(args.p_permission, 'analytics.read');
      assert.equal(args.p_user_id, 'user_test');
      return { data: analyticsGranted && args.p_brand_id === 'fixture' };
    }
  })
});
stub('../services/clerkMetadata.service', {
  getUserPublicMetadata: async () => ({ role: legacyRole }),
  getMetadataBrandId: () => 'fixture'
});
stub('../services/aiUsage.service', {
  meteringEnabled: () => true,
  getSharedAiUsageSummary: async (brandId, actorId) => {
    sharedReads++;
    assert.deepEqual([brandId, actorId], ['fixture', 'user_test']);
    return sharedAllowed ? { day: '2026-12-26', creditsConsumed: '0.03', trialExpiresAt: '2026-12-28T00:00:00Z',
      calls: 2, tokens: 30000, estimatedUsd: 99, costCapMicrorupees: 30000000, trial: { max_calls_per_day: 30 } } : null;
  },
  getAiUsageSummary: async () => {
    return { day: '2026-12-26', meteringEnabled: true, calls: 2, tokens: 99, settledTokens: 30, estimatedUsd: 1, knownEstimatedUsd: 1,
      trial: { enabled: true, access_mode: 'trial', ends_at: '2026-12-28T00:00:00Z', max_calls_per_day: 30, internalNote: 'private' } };
  },
  saveTrialLimit: async () => { saves++; return {}; }
});

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.SUPABASE_URL = 'http://127.0.0.1';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'fixture-key';
  process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'true';
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { sessionType: 'clerk', userId: 'user_test' };
    next();
  });
  app.use(require('../routes/aiTrial.routes'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const put = () => fetch(base + '/fixture', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, accessMode: 'trial',
      startsAt: '2026-01-01T00:00:00Z', endsAt: '2026-01-02T00:00:00Z',
      maxCallsPerDay: 30, maxTokensPerDay: 30000 })
  });
  try {
    const allowed = await fetch(base + '/fixture');
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await allowed.json(), {
      day: '2026-12-26', meteringEnabled: true, creditsConsumed: '0.03', trialExpiresAt: '2026-12-28T00:00:00Z'
    });
    assert.equal((await fetch(base + '/foreign')).status, 403);
    analyticsGranted = false;
    assert.equal((await fetch(base + '/fixture')).status, 403);
    assert.equal(sharedReads, 1);
    analyticsGranted = true;
    sharedAllowed = false;
    assert.equal((await fetch(base + '/fixture')).status, 403);
    assert.equal(sharedReads, 2);
    assert.equal((await put()).status, 403);
    assert.equal(saves, 0);

    process.env.WORKSPACE_TEAM_STAGING_ENABLED = 'false';
    const legacy = await fetch(base + '/fixture');
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get('cache-control'), 'private, no-store');
    assert.equal((await legacy.json()).estimatedUsd, 1);
    assert.equal((await put()).status, 200);
    assert.equal(saves, 1);

    legacyRole = 'client';
    const legacyCustomer = await fetch(base + '/fixture');
    assert.equal(legacyCustomer.status, 200);
    assert.equal(legacyCustomer.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await legacyCustomer.json(), {
      day: '2026-12-26', meteringEnabled: true, creditsConsumed: '0.03', trialExpiresAt: '2026-12-28T00:00:00Z'
    });
    assert.equal((await fetch(base + '/foreign')).status, 403);
    assert.equal((await put()).status, 403);
    assert.equal(saves, 1);
    console.log('PASS Team AI usage scope, revocation, cost redaction and legacy settings gate');
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
