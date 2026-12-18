const assert = require("node:assert/strict");
const { requireWorkspacePermission } = require("../middleware/workspacePermission.middleware");

async function main() {
  const env = {
    NODE_ENV: "test",
    WORKSPACE_TEAM_STAGING_ENABLED: "true",
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SERVICE_ROLE_KEY: "test"
  };
  let calls = 0;
  let legacyCalls = 0;
  let role;
  let unavailable = false;
  let observedScope;
  const deps = {
    env,
    legacyAccess: (_req, _res, next) => { legacyCalls++; return next(); },
    connect: () => ({
      rpc: async (name, scope) => {
        calls++;
        observedScope = { p_user_id: scope.p_user_id, p_brand_id: scope.p_brand_id };
        if (name === "workspace_team_read_allowed") {
          if (unavailable) return { error: { message: "private" } };
          const permitted = scope.p_permission === "analytics.read"
            ? ["owner", "admin", "manager"] : ["owner", "admin"];
          return { data: permitted.includes(role) };
        }
        assert(["workspace_team_role", "workspace_team_operational_role"].includes(name));
        return unavailable ? { error: { message: "private" } } : { data: role };
      }
    })
  };

  async function check(permission, sessionType = "clerk", brandId = "tenant-a") {
    let status;
    let cache;
    const res = {
      set(_header, value) { cache = value; },
      status(value) { status = value; return this; },
      json() {}
    };
    await requireWorkspacePermission(permission, deps)({
      auth: { userId: "verified-user", sessionType },
      params: { brandId },
      body: { brandId: "other", userId: "other", role: "owner" }
    }, res, () => { status = 200; });
    return { status, cache };
  }

  for (const candidate of ["owner", "admin", "manager", "agent", "viewer", null, "teviq_admin"]) {
    role = candidate;
    const analyticsAllowed = ["owner", "admin", "manager"].includes(candidate);
    const knowledgeAllowed = ["owner", "admin"].includes(candidate);
    assert.deepEqual(await check("analytics.read"), { status: analyticsAllowed ? 200 : 403, cache: "private, no-store" });
    assert.equal((await check("conversation.list")).status, analyticsAllowed || candidate === "agent" ? 200 : 403);
    assert.equal((await check("conversation.read")).status, analyticsAllowed ? 200 : 403);
    assert.equal((await check("conversation.handoff")).status, analyticsAllowed ? 200 : 403);
    assert.equal((await check("knowledge.read")).status, knowledgeAllowed ? 200 : 403);
    assert.equal((await check("knowledge.write")).status, knowledgeAllowed ? 200 : 403);
    assert.deepEqual(await check("workspace.settings"), { status: knowledgeAllowed ? 200 : 403, cache: "private, no-store" });
    assert.equal((await check("subscription.entitlements")).status, candidate && candidate !== "teviq_admin" ? 200 : 403);
    assert.equal((await check("channels.manage")).status, candidate === "owner" ? 200 : 403);
    assert.equal((await check("channels.status")).status, analyticsAllowed || candidate === "agent" ? 200 : 403);
    assert.deepEqual(await check("billing.owner"), { status: candidate === "owner" ? 200 : 403, cache: "private, no-store" });
  }

  role = "admin";
  assert.equal((await check("knowledge.write")).status, 200);
  role = null;
  assert.equal((await check("knowledge.write")).status, 403);
  assert.deepEqual(observedScope, { p_user_id: "verified-user", p_brand_id: "tenant-a" });
  assert.equal((await check("analytics.read", "clerk", "tenant-b")).status, 403);
  assert.equal(observedScope.p_brand_id, "tenant-b");
  const callsBeforeDemo = calls;
  assert.equal((await check("analytics.read", "demo")).status, 403);
  assert.equal((await check("billing.owner", "demo")).status, 403);
  assert.equal(calls, callsBeforeDemo);
  unavailable = true;
  assert.equal((await check("analytics.read")).status, 503);
  env.SUPABASE_URL = "https://unverified.example";
  assert.equal((await check("analytics.read")).status, 503);
  assert.equal(legacyCalls, 0);
  env.NODE_ENV = "production";
  assert.equal((await check("analytics.read")).status, 200);
  assert.equal(legacyCalls, 1);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
