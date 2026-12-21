const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { requireWorkspaceTransferSession } = require("../middleware/workspaceTransferSession.middleware");
const { createWorkspaceTeamRouter } = require("../routes/workspaceTeam.routes");

async function main() {
  const env = {
    NODE_ENV: "test",
    WORKSPACE_TEAM_STAGING_ENABLED: "true",
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SERVICE_ROLE_KEY: "fixture"
  };
  const transferEnv = {
    ...env, WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED: "true",
    ISOLATED_TEST_DASHBOARD_URL: "https://staging.example"
  };
  let liveSession = "active";
  const verifyTransfer = requireWorkspaceTransferSession({
    env: transferEnv, loadSession: async id => ({ id, userId: "actor", status: liveSession })
  });
  async function transferCheck(overrides = {}) {
    const req = { auth: { userId: "actor", sessionId: "session", sessionType: "clerk", claims: {
      sub: "actor", sid: "session", azp: transferEnv.ISOLATED_TEST_DASHBOARD_URL,
      fva: [0, -1], iat: Math.floor(Date.now() / 1000), ...overrides
    } } };
    const res = { status(code) { this.code = code; return this; }, json(data) { this.error = data.error; } };
    await verifyTransfer(req, res, () => { res.code = 200; });
    return [res.code, res.error];
  }
  assert.deepEqual(await transferCheck(), [200, undefined]);
  transferEnv.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND = "";
  assert.deepEqual(await transferCheck(), [404, "not_found"]);
  delete transferEnv.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND;
  assert.deepEqual(await transferCheck({ fva: [30, 0] }), [200, undefined]);
  assert.deepEqual(await transferCheck({ fva: [0, 20] }), [403, "workspace_transfer_reverification_required"]);
  assert.deepEqual(await transferCheck({ iat: 1 }), [403, "workspace_transfer_reverification_required"]);
  assert.deepEqual(await transferCheck({ azp: "https://other.example" }), [403, "workspace_transfer_session_required"]);
  assert.deepEqual(await transferCheck({ act: { sub: "operator" } }), [403, "workspace_transfer_session_required"]);
  liveSession = "revoked";
  assert.deepEqual(await transferCheck(), [403, "workspace_transfer_session_required"]);
  transferEnv.WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED = "false";
  assert.deepEqual(await transferCheck(), [404, "not_found"]);

  const workspaces = [{ brand_id: "one", brand_name: "One", role: "agent" }];
  let issuedHash;
  let invitationPlanChanged = false;
  let paidEntitlements;
  let calls = 0;
  let rpcUnavailable = false;
  let transferContext = null;
  let transferAdvisory = null;
  let advisoryReads = [];
  let acceptedTransfers = 0;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { userId: "verified-user", sessionType: req.get("x-test-session") };
    if (req.get("x-test-invitation-overrides")) req.auth.userId = "overrides-owner-fixture";
    if (req.get("x-test-invitation-rate-limit")) req.auth.userId = "rate-limit-fixture";
    if (req.get("x-test-invitation-payment-required")) req.auth.userId = "payment-required-fixture";
    if (req.get("x-transfer-session")) {
      req.auth.userId = "transfer-recipient";
      req.auth.sessionId = "transfer-session";
      req.auth.claims = {
        sub: req.auth.userId, sid: req.auth.sessionId, azp: env.ISOLATED_TEST_DASHBOARD_URL,
        fva: [0, 0], iat: Math.floor(Date.now() / 1000)
      };
    }
    next();
  });
  app.use("/api/workspace-team", createWorkspaceTeamRouter({
    env,
    loadTransferSession: async id => ({ id, userId: "transfer-recipient", status: "active" }),
    getClerkUser: async (userId) => ({
      id: userId,
      emailAddresses: [
        { emailAddress: "Verified@Example.com", verification: { status: "verified" } },
        { emailAddress: "other@example.com", verification: { status: "unverified" } }
      ]
    }),
    connect: () => ({
      rpc(name, args) {
        calls++;
        if (name === "workspace_team_activity_analytics_allowed") {
          assert.deepEqual(Object.keys(args).sort(), ["p_actor", "p_brand_id"]);
          assert.equal(args.p_actor, "verified-user");
          return { data: args.p_brand_id === "owned" };
        }
        if (name === "read_workspace_team_activity_analytics") {
          assert.equal(args.p_actor, "verified-user");
          assert.equal(args.p_after_actor, "previous");
          return { data: args.p_brand_id === "owned"
            ? { startAt: "2026-11-18", endAt: "2026-12-18", contributors: [] } : null };
        }
        if (name === "customer_workspace_assistant_settings") {
          assert.equal(args.p_actor, "verified-user");
          if (args.p_brand_id !== "owned") return { data: null };
          if (args.p_expected_version !== undefined && args.p_expected_version !== 2) {
            return { data: { status: "conflict" } };
          }
          return { data: { status: "ok", brandId: "owned", replyTone: args.p_reply_tone || "friendly",
            salesLanguage: args.p_sales_language || "English", version: args.p_expected_version === undefined ? 2 : 3,
            vendorKey: "fixture-secret" } };
        }
        if (name === "list_workspace_team_invitation_history") {
          assert.equal(args.p_actor, "verified-user");
          if (args.p_brand_id !== "owned") return { data: null };
          if (args.p_before_id !== null) {
            assert.equal(args.p_before_id, "228f3986-1f35-4895-860d-000000000049");
            return { data: [{ id: "228f3986-1f35-4895-860d-000000000050", state: "expired" }] };
          }
          return { data: Array.from({ length: 51 }, (_, index) => ({
            id: "228f3986-1f35-4895-860d-" + String(index).padStart(12, "0"), state: "expired"
          })) };
        }
        if (name === "list_customer_assistant_settings_audit") {
          assert.equal(args.p_actor, "verified-user");
          if (args.p_brand_id !== "owned") return { data: null };
          return { data: [{
            eventId: "synthetic-audit", source: "platform", actorId: "private-platform-actor",
            actorRole: "technical_admin", occurredAt: "2026-12-19T12:00:00Z",
            changes: { before: { replyTone: "default", salesLanguage: "English", extra: "fixture-secret" },
              after: { replyTone: "friendly", salesLanguage: "English" } }
          }] };
        }
        if (name === "workspace_transfer_billing_advisory") {
          assert.deepEqual(Object.keys(args).sort(), ["p_actor", "p_brand"]);
          assert.equal(args.p_actor, "transfer-recipient");
          return { data: args.p_brand === "owned" ? (advisoryReads.length ? advisoryReads.shift() : transferAdvisory) : null };
        }
        if (name === "workspace_transfer_acceptance_context") {
          assert.equal(args.p_actor, "transfer-recipient");
          return { data: args.p_brand === "owned" ? transferContext : null };
        }
        if (name === "accept_workspace_ownership_transfer") {
          assert.deepEqual(args, {
            p_brand: "owned", p_actor: "transfer-recipient", p_request: "228f3986-1f35-4895-860d-4ac5b400a9ba",
            p_fingerprint: null, p_checked_at: null
          });
          acceptedTransfers++;
          transferContext = { accepted: true };
          return { data: "accepted" };
        }
        if (name === "page_workspace_team_activity") {
          assert.equal(args.p_user_id, "verified-user");
          return { data: args.p_after === null ? { activity: [], next: null } : null };
        }
        if (name === "mark_workspace_team_activity_read") {
          assert.equal(args.p_user_id, "verified-user");
          return { data: [
            "member:228f3986-1f35-4895-860d-4ac5b400a9ba",
            "transfer-ended:228f3986-1f35-4895-860d-4ac5b400a9ba",
            "downgrade-scheduled:228f3986-1f35-4895-860d-4ac5b400a9ba",
            "seat-capacity:228f3986-1f35-4895-860d-4ac5b400a9ba"
          ].includes(args.p_event_id) };
        }
        if (name === "set_workspace_team_downgrade_retention") {
          assert.deepEqual(args, {
            p_brand_id: "owned", p_actor: "verified-user",
            p_replacement_id: "228f3986-1f35-4895-860d-4ac5b400a9ba", p_member_ids: ["member"]
          });
          return { data: true };
        }
        if (name === "set_workspace_team_read_override") {
          assert.deepEqual(args, {
            p_brand_id: "owned", p_actor: "verified-user", p_member: "member",
            p_permission: "knowledge.read", p_allowed: true
          });
          return { data: true };
        }
        if (name === "change_workspace_team_member_role") {
          assert.deepEqual(args, {
            p_brand_id: "owned", p_actor: "verified-user", p_member: "member", p_role: "agent"
          });
          return { data: true };
        }
        if (name === "list_workspace_team_member_audit") {
          assert.equal(args.p_user_id, "verified-user");
          return { data: args.p_brand_id === "owned" ? [] : null };
        }
        if (name === "change_workspace_team_member_status") {
          assert.deepEqual(args, {
            p_brand_id: "owned", p_actor: "verified-user", p_member: "member", p_status: "suspended"
          });
          return { data: true };
        }
        if (name === "list_workspace_team_pending_invitations") {
          assert.equal(args.p_user_id, "verified-user");
          return { data: args.p_brand_id === "owned" ? [] : null };
        }
        if (name === "revoke_workspace_team_invitation") {
          assert.equal(args.p_actor, "verified-user");
          assert.equal(args.p_invitation_id, "228f3986-1f35-4895-860d-4ac5b400a9ba");
          return { data: args.p_brand_id === "owned" };
        }
        if (name === "reserve_workspace_team_invitation" || name === "replace_workspace_team_invitation") {
          if (args.p_actor === "rate-limit-fixture") {
            return { error: { code: "PT429", message: "team_invitation_rate_limited" } };
          }
          assert.ok(["verified-user", "payment-required-fixture"].includes(args.p_actor));
          assert.equal(args.p_brand_id, "owned");
          if (name === "reserve_workspace_team_invitation") {
            assert.equal(args.p_email, "invitee@example.com");
            assert.equal(args.p_role, "viewer");
          } else {
            assert.equal(args.p_invitation_id, "228f3986-1f35-4895-860d-4ac5b400a9ba");
          }
          if (args.p_actor === "payment-required-fixture") {
            return { error: { code: "PT409", message: "team_paid_cycle_required" } };
          }
          issuedHash = args.p_token_hash;
          return { data: "228f3986-1f35-4895-860d-4ac5b400a9ba" };
        }
        if (name === "reserve_workspace_team_invitation_with_overrides") {
          assert.equal(args.p_actor, "overrides-owner-fixture");
          assert.equal(args.p_brand_id, "owned");
          assert.equal(args.p_role, "viewer");
          assert.deepEqual(args.p_read_overrides, {"knowledge.read": true, "analytics.read": false});
          assert.equal(args.p_test_recipient, null);
          assert.equal(args.p_encrypted_code, null);
          return { data: "228f3986-1f35-4895-860d-4ac5b400a9ba" };
        }
        if (name === "accept_workspace_team_invitation") {
          assert.deepEqual(args.p_verified_emails, ["verified@example.com"]);
          assert.equal(args.p_user_id, invitationPlanChanged ? "overrides-owner-fixture" : "verified-user");
          assert.match(args.p_token_hash, /^[0-9a-f]{64}$/);
          return invitationPlanChanged
            ? { error: { code: "PT409", message: "team_invitation_permissions_unavailable" } }
            : { data: "owned" };
        }
        if (name === "workspace_team_roster") {
          assert.equal(args.p_user_id, "verified-user");
          return { data: args.p_brand_id === "owned"
            ? { ownerUserId: "verified-user", members: [], paidEntitlements }
            : null };
        }
        assert.equal(name, "list_workspace_team_access");
        assert.deepEqual(args, { p_user_id: "verified-user" });
        if (rpcUnavailable) return { error: { message: "private database detail" } };
        return { data: workspaces };
      }
    })
  }));

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/workspace-team?userId=other`;
    const request = (sessionType) => fetch(url, { headers: { "x-test-session": sessionType } });
    assert.equal((await request("demo")).status, 403);
    assert.equal(calls, 0);

    const response = await request("clerk");
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), { workspaces });
    assert.equal(calls, 1);

    const rosterUrl = (brandId) => new URL(
      `/api/workspace-team/${brandId}/members?userId=other`, url
    );
    const roster = await fetch(rosterUrl("owned"), { headers: { "x-test-session": "clerk" } });
    assert.equal(roster.status, 200);
    assert.equal(roster.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await roster.json(), { ownerUserId: "verified-user", members: [] });
    paidEntitlements = { planVersion: "starter-test-v1", seatLimit: 3, customPermissions: false, advancedAnalytics: false };
    const paidRoster = await fetch(rosterUrl("owned"), { headers: { "x-test-session": "clerk" } });
    assert.equal(paidRoster.status, 200);
    assert.deepEqual((await paidRoster.json()).paidEntitlements, { ...paidEntitlements, planName: "Starter" });
    paidEntitlements = { ...paidEntitlements, planVersion: "unknown-version" };
    const unknownRoster = await fetch(rosterUrl("owned"), { headers: { "x-test-session": "clerk" } });
    assert.equal(unknownRoster.status, 200);
    assert.deepEqual((await unknownRoster.json()).paidEntitlements, paidEntitlements);
    assert.equal((await fetch(rosterUrl("other"), {
      headers: { "x-test-session": "clerk" }
    })).status, 403);
    assert.equal((await fetch(rosterUrl("owned"), {
      headers: { "x-test-session": "demo" }
    })).status, 403);

    const acceptance = await fetch(new URL("/api/workspace-team/invitations/accept", url), {
      method: "POST",
      headers: { "x-test-session": "clerk", "content-type": "application/json" },
      body: JSON.stringify({ token: "a".repeat(43), email: "other@example.com" })
    });
    assert.equal(acceptance.status, 200);
    assert.deepEqual(await acceptance.json(), { brandId: "owned" });

    const inviteUrl = (brand, id = "") => new URL(`/api/workspace-team/${brand}/invitations${id}`, url);
    const headers = { "x-test-session": "clerk" };
    const pending = await fetch(inviteUrl("owned"), { headers });
    assert.deepEqual(await pending.json(), { invitations: [] });
    assert.equal((await fetch(inviteUrl("other"), { headers })).status, 403);
    const id = "/228f3986-1f35-4895-860d-4ac5b400a9ba";
    assert.equal((await fetch(inviteUrl("owned", id), { headers, method: "DELETE" })).status, 204);
    assert.equal((await fetch(inviteUrl("other", id), { headers, method: "DELETE" })).status, 403);

    const issue = (suffix, context = {}) => fetch(inviteUrl("owned", suffix), {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", ...context },
      body: JSON.stringify({ email: " Invitee@Example.com ", role: "viewer" })
    });
    const created = await issue("");
    assert.equal(created.status, 201);
    assert.equal(created.headers.get("cache-control"), "private, no-store");
    const original = await created.json();
    assert.equal(createHash("sha256").update(original.token).digest("hex"), issuedHash);
    const resent = await issue(`${id}/resend`);
    assert.equal(resent.status, 201);
    const replacement = await resent.json();
    assert.notEqual(replacement.token, original.token);
    assert.equal(createHash("sha256").update(replacement.token).digest("hex"), issuedHash);
    for (const suffix of ["", `${id}/resend`]) {
      const deniedInvitation = await issue(suffix, { "x-test-invitation-payment-required": "true" });
      assert.equal(deniedInvitation.status, 409);
      assert.equal(deniedInvitation.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await deniedInvitation.json(), { error: "team_paid_cycle_required" });
    }

    const suspension = await fetch(new URL("/api/workspace-team/owned/members/member/status", url), {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ status: "suspended" })
    });
    assert.equal(suspension.status, 204);

    const roleUrl = new URL("/api/workspace-team/owned/members/member/role", url);
    const changeRole = (role) => fetch(roleUrl, {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ role })
    });
    assert.equal((await changeRole("agent")).status, 204);
    assert.equal((await changeRole("owner")).status, 400);
    const audit = (brand) => fetch(new URL(`/api/workspace-team/${brand}/member-audit`, url), { headers });
    assert.deepEqual(await (await audit("owned")).json(), { events: [] });
    assert.equal((await audit("other")).status, 403);

    const override = (permission) => fetch(
      new URL(`/api/workspace-team/owned/members/member/permissions/${permission}`, url), {
        method: "PUT", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ allowed: true })
      }
    );
    assert.equal((await override("knowledge.read")).status, 204);

    const retention = await fetch(new URL(`/api/workspace-team/owned/downgrades${id}/retention`, url), {
      method: "PUT", headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ memberIds: ["member"], actor: "spoofed" })
    });
    assert.equal(retention.status, 204);

    const activityUrl = new URL("/api/workspace-team/activity?userId=other", url);
    const activity = await fetch(activityUrl, { headers });
    assert.deepEqual(await activity.json(), { activity: [], next: null });
    const after = "member:228f3986-1f35-4895-860d-4ac5b400a9ba";
    activityUrl.searchParams.set("after", after);
    assert.equal((await fetch(activityUrl, { headers })).status, 404);
    activityUrl.searchParams.append("after", after);
    assert.equal((await fetch(activityUrl, { headers })).status, 400);
    const readEvent = (eventId) => fetch(new URL(`/api/workspace-team/activity/${eventId}/read`, url), {
      method: "PUT", headers
    });
    assert.equal((await readEvent("member:228f3986-1f35-4895-860d-4ac5b400a9ba")).status, 204);
    assert.equal((await readEvent("member:228f3986-1f35-4895-860d-4ac5b400a9bb")).status, 404);
    assert.equal((await readEvent("seat-capacity:228f3986-1f35-4895-860d-4ac5b400a9ba")).status, 204);
    assert.equal((await readEvent("seat-capacity:228f3986-1f35-4895-860d-4ac5b400a9bb")).status, 404);
    activityUrl.searchParams.set("after", "seat-capacity:228f3986-1f35-4895-860d-4ac5b400a9bb");
    assert.equal((await fetch(activityUrl, { headers })).status, 404);

    rpcUnavailable = true;
    const failed = await request("clerk");
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: "workspace_access_unavailable" });

    const callsBeforeInvalidEnvironment = calls;
    env.SUPABASE_URL = "https://unverified.example";
    assert.equal((await request("clerk")).status, 503);
    env.NODE_ENV = "production";
    assert.equal((await request("clerk")).status, 404);
    assert.equal(calls, callsBeforeInvalidEnvironment);

    env.NODE_ENV = "test";
    env.SUPABASE_URL = "http://127.0.0.1:54321";
    const inviteWithOverrides = (role, readOverrides) => fetch(inviteUrl("owned"), {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "x-test-invitation-overrides": "true" },
      body: JSON.stringify({ email: "invitee@example.com", role, readOverrides })
    });
    assert.equal((await inviteWithOverrides("viewer", {"knowledge.read": true, "analytics.read": false})).status, 201);
    assert.equal((await inviteWithOverrides("agent", {"knowledge.read": true})).status, 400);
    assert.equal((await inviteWithOverrides("viewer", {"billing.manage": true})).status, 400);
    assert.equal((await inviteWithOverrides("viewer", {"knowledge.read": "true"})).status, 400);
    invitationPlanChanged = true;
    const incompatibleInvitation = await fetch(new URL("/api/workspace-team/invitations/accept", url), {
      method: "POST", headers: { ...headers, "Content-Type": "application/json", "x-test-invitation-overrides": "true" },
      body: JSON.stringify({ token: "x".repeat(43) })
    });
    assert.equal(incompatibleInvitation.status, 409);
    assert.deepEqual(await incompatibleInvitation.json(), { error: "team_invitation_permissions_unavailable" });
    invitationPlanChanged = false;
    const limited = await fetch(inviteUrl("owned", `${id}/resend`), {
      method: "POST", headers: { ...headers, "x-test-invitation-rate-limit": "true" }
    });
    assert.equal(limited.status, 429);
    assert.deepEqual(await limited.json(), { error: "team_invitation_rate_limited" });
    assert.equal((await readEvent("transfer-ended:228f3986-1f35-4895-860d-4ac5b400a9ba")).status, 204);
    assert.equal((await readEvent("transfer-created:228f3986-1f35-4895-860d-4ac5b400a9ba")).status, 404);
    assert.equal((await readEvent("transfer-ended:bad")).status, 400);
    assert.equal((await readEvent("downgrade-scheduled:228f3986-1f35-4895-860d-4ac5b400a9ba")).status, 204);
    const analytics = brand => fetch(new URL(
      `/api/workspace-team/${brand}/activity-analytics?after=previous&actor=forged`, url
    ), { headers });
    const report = await analytics("owned");
    assert.equal(report.status, 200);
    assert.equal(report.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await report.json(), { startAt: "2026-11-18", endAt: "2026-12-18", contributors: [], next: null });
    assert.equal((await analytics("unowned")).status, 403);
    const reportAccess = brand => fetch(new URL(
      `/api/workspace-team/${brand}/activity-analytics?view=access&actor=forged`, url
    ), { headers });
    const access = await reportAccess("owned");
    assert.equal(access.status, 204);
    assert.equal(access.headers.get("cache-control"), "private, no-store");
    assert.equal(await access.text(), "");
    assert.equal((await reportAccess("unowned")).status, 403);

    env.ISOLATED_TEST_DASHBOARD_URL = "https://staging.example";
    env.WORKSPACE_OWNERSHIP_TRANSFER_STAGING_ENABLED = "true";
    const accept = (brand, session = "clerk") => fetch(new URL(
      `/api/workspace-team/${brand}/ownership-transfers/228f3986-1f35-4895-860d-4ac5b400a9ba/accept`, url
    ), {
      method: "POST",
      headers: { "x-test-session": session, "x-transfer-session": "true", "Content-Type": "application/json" },
      body: JSON.stringify({ p_actor: "forged", p_fingerprint: "forged" })
    });
    assert.equal((await accept("owned", "demo")).status, 403);
    env.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND = "owned";
    assert.equal((await accept("unowned")).status, 404);
    delete env.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND;
    assert.equal((await accept("unowned")).status, 403);
    env.WORKSPACE_OWNERSHIP_TRANSFER_TEST_BRAND = "owned";
    transferContext = { accepted: false, blocked: true };
    assert.equal((await accept("owned")).status, 409);
    transferContext = { accepted: false, blocked: false, snapshot: null };
    const accepted = await accept("owned");
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { accepted: true });
    assert.deepEqual(await (await accept("owned")).json(), { accepted: true });
    assert.equal(acceptedTransfers, 1);

    const billingAdvisory = (brand, transferHeaders = { "x-test-session": "clerk", "x-transfer-session": "true" }) =>
      fetch(new URL(`/api/workspace-team/${brand}/ownership-transfers/billing-blockers?actor=forged`, url),
        { headers: transferHeaders });
    assert.equal((await billingAdvisory("unowned")).status, 404);
    assert.equal((await billingAdvisory("owned", headers)).status, 403);
    assert.equal((await billingAdvisory("owned")).status, 403);
    transferAdvisory = { blockers: ["subscription_payment_review"], snapshot: { private: "fixture-provider-reference" } };
    const held = await billingAdvisory("owned");
    assert.equal(held.status, 200);
    assert.equal(held.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await held.json(), { blockers: ["subscription_payment_review"] });
    transferAdvisory = { blockers: [], snapshot: null };
    const clear = await billingAdvisory("owned");
    assert.equal(clear.status, 200);
    assert.deepEqual(await clear.json(), { blockers: [] });
    const billing = require("../services/subscriptionBilling.service");
    const evidence = require("../services/billingFinancialEvidence.service");
    const dependencies = billing.dependencies;
    const verifyClosure = evidence.verifyTransferMandateClosure;
    try {
      let closureVerified = true;
      const snapshot = { fingerprint: "before", subscription: { id: "synthetic-subscription" } };
      billing.dependencies = () => ({ gateway: {} });
      evidence.verifyTransferMandateClosure = async ({ subscription }) => {
        assert.deepEqual(subscription, snapshot.subscription);
        return closureVerified;
      };
      advisoryReads = [{ blockers: [], snapshot }, null];
      assert.equal((await billingAdvisory("owned")).status, 403);
      advisoryReads = [{ blockers: [], snapshot }, { blockers: [], snapshot: { ...snapshot, fingerprint: "after" } }];
      const changed = await billingAdvisory("owned");
      assert.equal(changed.status, 200);
      assert.deepEqual(await changed.json(), { blockers: ["subscription_billing_state_changed"] });
      closureVerified = false;
      advisoryReads = [{ blockers: [], snapshot }, { blockers: [], snapshot }];
      const unresolved = await billingAdvisory("owned");
      assert.equal(unresolved.status, 200);
      assert.deepEqual(await unresolved.json(), { blockers: ["subscription_provider_closure_unverified"] });
    } finally {
      billing.dependencies = dependencies;
      evidence.verifyTransferMandateClosure = verifyClosure;
    }

    const assistantUrl = new URL("/api/workspace-team/owned/assistant-settings?actor=spoofed", url);
    const assistant = await fetch(assistantUrl, { headers: { "x-test-session": "clerk" } });
    assert.equal(assistant.status, 200);
    assert.equal(assistant.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await assistant.json(), { brandId: "owned", replyTone: "friendly", salesLanguage: "English", version: 2 });
    assert.equal((await fetch(assistantUrl, { headers: { "x-test-session": "demo" } })).status, 403);
    const patchAssistant = (input, target = assistantUrl) => fetch(target, {
      method: "PATCH", headers: { "x-test-session": "clerk", "content-type": "application/json" },
      body: JSON.stringify(input)
    });
    assert.equal((await patchAssistant({ version: 2, replyTone: "arbitrary instruction" })).status, 400);
    assert.equal((await patchAssistant({ version: 2, salesLanguage: "Hindi", actor: "spoofed" })).status, 400);
    assert.equal((await patchAssistant({ version: 1, salesLanguage: "Hindi" })).status, 409);
    const assistantSaved = await patchAssistant({ version: 2, salesLanguage: "Hindi" });
    assert.equal(assistantSaved.status, 200);
    assert.deepEqual(await assistantSaved.json(), { brandId: "owned", replyTone: "friendly", salesLanguage: "Hindi", version: 3 });
    const foreignAssistant = new URL("/api/workspace-team/foreign/assistant-settings", url);
    assert.equal((await patchAssistant({ version: 2, salesLanguage: "Hindi" }, foreignAssistant)).status, 403);
    const history = await fetch(new URL("/api/workspace-team/owned/assistant-settings/audit", url),
      { headers: { "x-test-session": "clerk" } });
    assert.equal(history.status, 200);
    assert.equal(history.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await history.json(), { events: [{
      eventId: "synthetic-audit", source: "platform", occurredAt: "2026-12-19T12:00:00Z",
      changes: { before: { replyTone: "default", salesLanguage: "English" },
        after: { replyTone: "friendly", salesLanguage: "English" } }
    }] });
    assert.equal((await fetch(new URL("/api/workspace-team/foreign/assistant-settings/audit", url),
      { headers: { "x-test-session": "clerk" } })).status, 403);

    const historyUrl = new URL("/api/workspace-team/owned/invitation-history", url);
    const historyResponse = await fetch(historyUrl, { headers });
    assert.equal(historyResponse.status, 200);
    assert.equal(historyResponse.headers.get("cache-control"), "private, no-store");
    const invitationHistory = await historyResponse.json();
    assert.equal(invitationHistory.entries.length, 50);
    assert.equal(invitationHistory.next, invitationHistory.entries.at(-1).id);
    historyUrl.searchParams.set("before", invitationHistory.next);
    assert.deepEqual(await (await fetch(historyUrl, { headers })).json(), {
      entries: [{ id: "228f3986-1f35-4895-860d-000000000050", state: "expired" }], next: null
    });
    historyUrl.searchParams.set("before", "invalid");
    assert.equal((await fetch(historyUrl, { headers })).status, 400);
    assert.equal((await fetch(new URL("/api/workspace-team/other/invitation-history", url), { headers })).status, 403);
    env.WORKSPACE_TEAM_STAGING_ENABLED = "false";
    assert.equal((await patchAssistant({ version: 2, replyTone: "formal" })).status, 404);
    assert.equal((await fetch(historyUrl, { headers })).status, 404);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
