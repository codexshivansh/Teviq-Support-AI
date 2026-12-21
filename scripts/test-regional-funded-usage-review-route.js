const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');
const { createPlatformTeamRouter } = require('../routes/platformTeam.routes');

async function main() {
  const env = {
    NODE_ENV: 'staging',
    PLATFORM_TEAM_STAGING_ENABLED: 'true',
    REGIONAL_FUNDED_USAGE_REVIEW_TEST_ENABLED: 'true',
    SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    ISOLATED_TEST_SUPABASE_URL: 'https://eqhuiejxacgjmgrbubgw.supabase.co',
    PRODUCTION_SUPABASE_URL: 'https://example-production.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture',
    ISOLATED_TEST_DASHBOARD_URL: 'https://dashboard-staging.example'
  };
  const brand = 'review-workspace';
  const actor = 'user_ReviewFixture';
  const session = 'sess_ReviewFixture';
  const timestamp = '2026-12-21T14:31:01.123456+00:00';
  const laterTimestamp = '2026-12-21T14:31:01.123457+00:00';
  const idFor = row => `beef0000-0000-4000-8000-${String(row).padStart(12, '0')}`;
  const holdFields = {
    includedTokensHeld: '25', prepaidTokensHeld: '75',
    prepaidSubminorHeld: '90071992547409949999', adjustedPrepaidTokensHeld: '75'
  };
  const totalsByCurrency = [
    { currency: 'INR', holdCount: '1', ...holdFields },
    { currency: 'USD', holdCount: '20', ...holdFields }
  ];
  const rows = Array.from({ length: 21 }, (_, index) => ({
    id: idFor(index === 20 ? 0 : index + 1), createdAt: index === 20 ? laterTimestamp : timestamp, channel: 'whatsapp', fundingMode: 'paid_included_prepaid',
    status: 'unknown', currency: index === 0 ? 'INR' : 'USD',
    usagePriceVersion: index === 0 ? 'credit-recharge-inr-v2' : 'credit-recharge-usd-v1',
    maximumTokens: 100, ...holdFields, recordedTokens: null,
    outcomeUnknown: true, overCeiling: false, adjustmentBlocksReturn: false,
    providerRequestId: 'private-request', reply: 'private-reply'
  }));
  const calls = [];
  let role = 'platform_owner';
  let sessionStatus = 'active';
  let actorAge = 0;
  let expiry = () => new Date(Date.now() + 60_000).toISOString();
  let duringRead = () => {};
  let duringCheck = () => {};
  let projection = { items: rows, totalsByCurrency };
  const app = express();
  app.use((req, _res, next) => {
    req.auth = {
      userId: actor, sessionId: session, sessionType: 'clerk',
      claims: { sub: actor, sid: session, azp: env.ISOLATED_TEST_DASHBOARD_URL,
        iat: Math.floor(Date.now() / 1000) - actorAge, fva: [0, 0] }
    };
    next();
  });
  app.use('/api/platform-team', createPlatformTeamRouter({
    env,
    loadSession: async () => ({ status: sessionStatus, id: session, userId: actor }),
    connect: () => ({ async rpc(name, args) {
      if (name === 'platform_team_role') {
        assert.deepEqual(args, { p_user_id: actor });
        return { data: role };
      }
      assert.equal(name, 'read_platform_regional_funded_usage_review');
      assert.equal(args.p_actor, actor);
      calls.push(args);
      if (args.p_brand !== brand) return { data: null };
      if (args.p_check_only) {
        assert.equal(args.p_after_id, null);
        assert.equal(args.p_after_at, null);
        return { data: duringCheck() ?? expiry() };
      }
      duringRead();
      if (args.p_after_id) {
        assert.equal(args.p_after_id, rows[19].id);
        assert.equal(args.p_after_at, timestamp);
        return { data: { items: rows.slice(20), totalsByCurrency } };
      }
      return { data: projection };
    } })
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const route = (workspace = brand, query = '') =>
    `http://127.0.0.1:${server.address().port}/api/platform-team/workspaces/${workspace}/regional-funded-usage-review${query}`;
  try {
    env.REGIONAL_FUNDED_USAGE_REVIEW_TEST_ENABLED = 'false';
    assert.equal((await fetch(route())).status, 404);
    env.REGIONAL_FUNDED_USAGE_REVIEW_TEST_ENABLED = 'true';
    env.NODE_ENV = 'production';
    assert.equal((await fetch(route())).status, 404);
    env.NODE_ENV = 'staging';

    role = 'technical_admin';
    assert.equal((await fetch(route())).status, 403);
    role = 'platform_owner';
    actorAge = 601;
    assert.equal((await fetch(route())).status, 403);
    actorAge = 0;
    assert.equal((await fetch(route('invalid.space'))).status, 400);
    assert.equal((await fetch(route(brand, '?after=invalid'))).status, 400);
    assert.equal((await fetch(route(brand, '?other=unaccepted'))).status, 400);
    assert.equal((await fetch(route(brand, '?after=a&after=b'))).status, 400);
    const invalidDate = Buffer.from(`${brand}|2026-02-30T14:31:01+00:00|${rows[0].id}`).toString('base64url');
    assert.equal((await fetch(route(brand, '?after=' + invalidDate))).status, 400);
    assert.equal(calls.length, 0);

    assert.equal((await fetch(route('unassigned'))).status, 403);
    const result = await fetch(route());
    assert.equal(result.status, 200);
    assert.match(result.headers.get('cache-control'), /private, no-store/);
    const page = await result.json();
    assert.equal(page.items.length, 20);
    assert.equal(page.items[19].id, rows[19].id);
    assert.equal(page.items[0].prepaidSubminorHeld, holdFields.prepaidSubminorHeld);
    assert.deepEqual(page.totalsByCurrency, totalsByCurrency);
    assert.doesNotMatch(JSON.stringify(page), /providerRequestId|private-request|private-reply/);

    const afterQuery = '?after=' + encodeURIComponent(page.next);
    const second = await (await fetch(route(brand, afterQuery))).json();
    assert.deepEqual(second.items.map(item => item.id), [rows[20].id]);
    assert.equal(second.next, null);
    assert.deepEqual(second.totalsByCurrency, totalsByCurrency);
    assert.equal((await fetch(route('another-workspace', afterQuery))).status, 400);

    duringRead = () => { sessionStatus = 'revoked'; };
    assert.equal((await fetch(route())).status, 403);
    duringRead = () => { role = 'support_staff'; };
    sessionStatus = 'active';
    assert.equal((await fetch(route())).status, 403);
    role = 'platform_owner';
    duringRead = () => {};
    expiry = () => null;
    assert.equal((await fetch(route())).status, 403);
    expiry = () => new Date(Date.now() - 1).toISOString();
    assert.equal((await fetch(route())).status, 403);
    expiry = () => new Date(Date.now() + 60_000).toISOString();
    // Expire the signed claim during the final DB check as well as before the read.
    duringCheck = () => {
      const requestAge = Date.now;
      const afterExpiry = requestAge() + 601_000;
      const result = new Date(afterExpiry + 60_000).toISOString();
      Date.now = () => afterExpiry;
      return result;
    };
    const realNow = Date.now;
    try {
      assert.equal((await fetch(route())).status, 403);
    } finally {
      Date.now = realNow;
    }
    duringCheck = () => {};

    projection = { items: [{ ...rows[0], prepaidSubminorHeld: 12 }], totalsByCurrency };
    assert.equal((await fetch(route())).status, 503);
    projection = { items: [{ ...rows[0], usagePriceVersion: rows[1].usagePriceVersion }], totalsByCurrency };
    assert.equal((await fetch(route())).status, 503);
    projection = { items: [rows[1], rows[0]], totalsByCurrency };
    assert.equal((await fetch(route())).status, 503);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  console.log('PASS regional usage review protection, redacted original-currency pages, and final authority');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
