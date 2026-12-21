const assert = require("node:assert/strict");
const { mock } = require("node:test");
const { checkStagingEmailDelivery } = require("./check-staging-email-delivery");
const { workspaceInvitationEmailConfig, platformInvitationEmailConfig, startWorkspaceInvitationEmailWorker,
  startPlatformInvitationEmailWorker } = require("../services/workspaceInvitationEmail.service");

const staging = "https://eqhuiejxacgjmgrbubgw.supabase.co";
const env = { SUPABASE_URL: staging, ISOLATED_TEST_SUPABASE_URL: staging,
  PRODUCTION_SUPABASE_URL: "https://production.example.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture" };
const brandId = "qa-email-delivery";
const id = "f3dbdac4-f4d9-4f2d-8967-374a353cebc2";
const time = "2026-12-20T11:00:00Z";
const membership = { eventId: id, state: "accepted", attempts: 1, deliveryStatus: "delivered", deliveryAt: time };
const wallet = { id, status: "accepted", attempt_count: 2, delivery_status: "bounced", delivery_at: time };

function fixture(payload, kind) {
  const requests = [];
  return {
    requests,
    request: async (url, options) => {
      requests.push(url);
      const expected = {
        member: ["workspace_member_email_delivery_review", { p_brand: brandId, p_event: id }],
        wallet: ["wallet_alert_delivery_review", { p_brand: brandId }],
        "workspace-invitation": ["invitation_email_delivery_review", { p_brand: brandId, p_event: id, p_kind: "workspace" }],
        "platform-invitation": ["invitation_email_delivery_review", { p_brand: null, p_event: id, p_kind: "platform" }]
      };
      const [rpc, args] = expected[kind];
      assert.equal(url, `${staging}/rest/v1/rpc/${rpc}`);
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.deepEqual(JSON.parse(options.body), args);
      return Response.json(payload);
    }
  };
}

const run = (provider, options = {}) => checkStagingEmailDelivery({
  env, kind: "member", brandId, eventId: id, expected: "delivered", request: provider.request, ...options
});

function verifySenderConfiguration() {
  const simulator = "delivered+fixture@resend.dev";
  const encryptionKey = Buffer.alloc(32, 42).toString("base64");
  const stagingEnv = { ...env, NODE_ENV: "staging", BILLING_TEST_ENABLED: "true",
    ISOLATED_TEST_DASHBOARD_URL: "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app",
    WORKSPACE_TEAM_STAGING_ENABLED: "true", WORKSPACE_INVITATION_EMAIL_STAGING_ENABLED: "true",
    WORKSPACE_INVITATION_EMAIL_STAGING_BRAND: brandId, WORKSPACE_INVITATION_EMAIL_STAGING_TO: simulator,
    WORKSPACE_INVITATION_RESEND_API_KEY: "re_fixture", WORKSPACE_INVITATION_EMAIL_ENCRYPTION_KEY: encryptionKey,
    PLATFORM_TEAM_STAGING_ENABLED: "true", PLATFORM_INVITATION_EMAIL_STAGING_ENABLED: "true",
    PLATFORM_INVITATION_EMAIL_STAGING_TO: simulator, PLATFORM_INVITATION_RESEND_API_KEY: "re_fixture",
    PLATFORM_INVITATION_EMAIL_ENCRYPTION_KEY: encryptionKey };
  assert.equal(workspaceInvitationEmailConfig(stagingEnv)?.brand, brandId);
  assert.equal(platformInvitationEmailConfig(stagingEnv)?.recipient, simulator);
  const log = mock.method(console, "info", () => {});
  try {
    const workspace = { ...stagingEnv, WORKSPACE_INVITATION_EMAIL_STAGING_TO: "private@example.invalid",
      WORKSPACE_INVITATION_EMAIL_ENCRYPTION_KEY: encryptionKey.slice(0, -2) + "p=" };
    assert.equal(workspaceInvitationEmailConfig(workspace), null);
    startWorkspaceInvitationEmailWorker(workspace)();
    const platform = { ...stagingEnv, PLATFORM_INVITATION_RESEND_API_KEY: "private-credential-fixture" };
    assert.equal(platformInvitationEmailConfig(platform), null);
    startPlatformInvitationEmailWorker(platform)();
    startWorkspaceInvitationEmailWorker({ ...stagingEnv, WORKSPACE_INVITATION_EMAIL_STAGING_ENABLED: "false" })();
    const production = { ...stagingEnv, NODE_ENV: "production" };
    assert.equal(workspaceInvitationEmailConfig(production), null);
    assert.equal(platformInvitationEmailConfig(production), null);
    startWorkspaceInvitationEmailWorker(production)();
    startPlatformInvitationEmailWorker(production)();
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [
      ["[workspace-invitation-email] Sender inactive. Check WORKSPACE_INVITATION_EMAIL_STAGING_TO, WORKSPACE_INVITATION_EMAIL_ENCRYPTION_KEY."],
      ["[platform-invitation-email] Sender inactive. Check PLATFORM_INVITATION_RESEND_API_KEY."],
      ["[workspace-invitation-email] Sender inactive. Check WORKSPACE_INVITATION_EMAIL_STAGING_ENABLED."]
    ]);
  } finally {
    log.mock.restore();
  }
}

async function main() {
  verifySenderConfiguration();
  const valid = fixture({ ...membership, recipient: "private", provider_id: "private" }, "member");
  assert.deepEqual(await run(valid), { kind: "member", ...membership });
  const bounded = fixture({ alerts: [{ id: "unrelated", status: "accepted" }, wallet], truncated: true }, "wallet");
  assert.deepEqual(await run(bounded, { kind: "wallet", eventId: id.toUpperCase(), expected: "bounced" }), {
    kind: "wallet", eventId: id, state: "accepted", attempts: 2, deliveryStatus: "bounced", deliveryAt: time
  });
  const workspaceInvite = fixture({ ...membership, recipient: "private", provider_id: "private" }, "workspace-invitation");
  assert.deepEqual(await run(workspaceInvite, { kind: "workspace-invitation" }), {
    kind: "workspace-invitation", ...membership
  });
  const platformInvite = fixture({ ...membership, deliveryStatus: "bounced" }, "platform-invitation");
  assert.deepEqual(await run(platformInvite, { kind: "platform-invitation", brandId: undefined, expected: "bounced" }), {
    kind: "platform-invitation", ...membership, deliveryStatus: "bounced"
  });
  await assert.rejects(run(platformInvite, { kind: "platform-invitation" }), /exact QA workspace/);

  await assert.rejects(run(fixture(null, "member")), /No delivery record matched/);
  await assert.rejects(run(fixture({ ...membership, eventId: "other" }, "member")), /No delivery record matched/);
  await assert.rejects(run(fixture({ ...membership, state: "queued" }, "member")), /acceptance has not been verified/);
  await assert.rejects(run(fixture({ ...membership, deliveryConflict: true }, "member")), /Conflicting provider receipts/);
  await assert.rejects(run(fixture({ alerts: [{ ...wallet, delivery_conflict: true }] }, "wallet"),
    { kind: "wallet", expected: "bounced" }), /Conflicting provider receipts/);
  await assert.rejects(run(fixture({ ...membership, deliveryStatus: "delayed" }, "member")), /expected delivered receipt/);
  await assert.rejects(run(fixture({ ...membership, deliveryStatus: "bounced" }, "member")), /expected delivered receipt/);
  await assert.rejects(run(fixture({ ...membership, deliveryAt: "invalid" }, "member")), /expected delivered receipt/);
  await assert.rejects(run(fixture({ alerts: [{ ...wallet, id: "other" }], truncated: true }, "wallet"),
    { kind: "wallet", expected: "bounced" }), /No delivery record matched/);
  const wrong = fixture(membership, "member");
  await assert.rejects(run(wrong, { brandId: "teviq" }), /exact QA workspace/);
  await assert.rejects(run(wrong, { env: { ...env, SUPABASE_URL: env.PRODUCTION_SUPABASE_URL } }), /isolated Teviq staging/);
  assert.deepEqual(wrong.requests, []);
  console.log("PASS staging email delivery checks require exact scoped acceptance and the expected terminal receipt.");
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
