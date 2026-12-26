const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { createPlatformTeamRouter } = require("../routes/platformTeam.routes");

async function main() {
  const env = {
    NODE_ENV: "staging", PLATFORM_TEAM_STAGING_ENABLED: "true", PLATFORM_TRIAL_ADMIN_STAGING_ENABLED: "false",
    SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
    ISOLATED_TEST_SUPABASE_URL: "https://eqhuiejxacgjmgrbubgw.supabase.co",
    PRODUCTION_SUPABASE_URL: "https://example-production.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "fixture",
    ISOLATED_TEST_DASHBOARD_URL: "https://dashboard-staging.example"
  };
  const actor = "user_TrialOperator";
  const session = "sess_TrialOperator";
  let active = true;
  let role = "platform_owner";
  let elapsed = 0;
  let mutationResult = "updated";
  let calls = [];
  const rows = Array.from({ length: 21 }, (_, index) => ({
    brandId: "scoped-" + String(index).padStart(2, "0"), name: "Scoped workspace",
    scopeExpiresAt: new Date(Date.now() + 120000).toISOString(), currency: "INR", source: "manual_pilot",
    startsAt: new Date(Date.now() - 360000).toISOString(), expiresAt: new Date(Date.now() + 360000).toISOString(),
    tokenCap: 500000, costCapMicrorupees: 30000000, usedTokens: 350, heldTokens: 100,
    estimatedCostMicrorupees: 10000, heldCostMicrorupees: 40000, state: "active",
    ownerId: "private-user", providerId: "private-subscription"
  }));
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = { userId: actor, sessionId: session, sessionType: "clerk",
      claims: { sub: actor, sid: session, azp: env.ISOLATED_TEST_DASHBOARD_URL,
        iat: Math.floor(Date.now() / 1000) - elapsed, fva: [0, 0] } };
    next();
  });
  app.use(createPlatformTeamRouter({
    env, loadSession: async () => ({ status: active ? "active" : "revoked", id: session, userId: actor }),
    connect: () => ({ async rpc(name, args) {
      if (name === "platform_team_role") return { data: role };
      calls.push({ name, args });
      assert.equal(args.p_actor, actor);
      if (name === "list_platform_regional_trials") return { data: args.p_after ? rows.slice(20) : rows };
      if (args.p_brand === "unassigned") return { data: "denied" };
      if (name === "grant_platform_regional_trial_pilot") return { data: "granted" };
      assert.equal(name, "adjust_platform_regional_trial");
      return { data: mutationResult };
    } })
  }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const run = (endpoint, method = "GET", body) => fetch(url + endpoint, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {})
  });
  const adjustment = { action: "adjust_caps", reason: "Approved pilot review", tokenCap: 450000,
    expectedTokenCap: 500000, costCapMicrorupees: 25000000, expectedCostCapMicrorupees: 30000000 };
  try {
    assert.equal((await run("/trials")).status, 404);
    env.PLATFORM_TRIAL_ADMIN_STAGING_ENABLED = "true";
    env.NODE_ENV = "production";
    assert.equal((await run("/trials")).status, 404);
    env.NODE_ENV = "staging";
    role = "operations_manager";
    assert.equal((await run("/trials")).status, 403);
    assert.equal((await run("/workspaces/scoped-00/trial", "PATCH", adjustment)).status, 403);
    role = "platform_owner";
    active = false;
    assert.equal((await run("/trials")).status, 403);
    active = true;
    elapsed = 601;
    assert.equal((await run("/workspaces/scoped-00/trial", "PATCH", adjustment)).status, 403);
    elapsed = 0;
    assert.equal((await run("/trials?after=a&after=b")).status, 400);
    assert.equal((await run("/workspaces/scoped-00/trial", "PATCH", { ...adjustment, firstDebitAt: "different" })).status, 400);
    assert.equal(calls.length, 0);

    const first = await run("/trials");
    assert.equal(first.status, 200);
    assert.match(first.headers.get("cache-control"), /private, no-store/);
    const page = await first.json();
    assert.equal(page.items.length, 20);
    assert.equal(page.next, "scoped-19");
    assert.equal(page.items[0].heldTokens, 100);
    assert.doesNotMatch(JSON.stringify(page), /private-user|private-subscription/);
    assert.equal((await (await run("/trials?after=scoped-19")).json()).items[0].brandId, "scoped-20");
    assert.equal((await run("/workspaces/unassigned/trial", "PATCH", adjustment)).status, 403);
    mutationResult = "cap_below_usage";
    const capRejected = await run("/workspaces/scoped-00/trial", "PATCH", adjustment);
    assert.equal(capRejected.status, 409);
    assert.equal((await capRejected.json()).error, "platform_trial_cap_below_usage");
    mutationResult = "updated";
    assert.deepEqual(await (await run("/workspaces/scoped-00/trial", "PATCH", adjustment)).json(), { status: "updated" });
    assert.deepEqual(calls.at(-1).args, { p_actor: actor, p_brand: "scoped-00", p_action: "adjust_caps",
      p_reason: adjustment.reason, p_token_cap: 450000, p_cost_cap: 25000000, p_expected_tokens: 500000, p_expected_cost: 30000000 });
    const grant = await run("/workspaces/scoped-00/trial/pilot", "POST", {
      trialId: "aaaaaaaa-1111-4333-8888-000000000001", expiresAt: new Date(Date.now() + 360000).toISOString(), reason: "Pilot approval"
    });
    assert.equal(grant.status, 201);
    assert.equal(calls.at(-1).name, "grant_platform_regional_trial_pilot");
    console.log("PASS scoped trial portal routes, staged gate, MFA, safe projections and pilot grant.");
  } finally {
    server.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
