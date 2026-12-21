const assert = require("node:assert/strict");
const { mock } = require("node:test");
const { checkStagingEmailDelivery } = require("./check-staging-email-delivery");
const { parseOptions, readEvidence, reportEvidence } = require("./test-staging-platform-invitation-email");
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

function verifyPlatformInvitationEvidence() {
  const run = "5a21de01fa01";
  const actor = "user_ApprovedOwner";
  const provider = "fb5ef091-ac3a-4ce5-b005-babbc0000034";
  const receipt = "msg_platform_approved_qa";
  const recipient = `delivered+teviq-platform-invite-${run}@resend.dev`;
  const scope = ["--run", run, "--outcome", "delivered", "--owner-id", actor, "--ca-file", "/test/qa.crt"];
  assert.deepEqual(parseOptions(["--action", "plan", "--run", run]).recipients, {
    delivered: recipient, bounced: `bounced+teviq-platform-invite-${run}@resend.dev`
  });
  const inspect = parseOptions(scope);
  const verify = parseOptions([...scope, "--action", "verify", "--invite-id", id, "--provider-id", provider,
    "--receipt-id", receipt]);
  assert.throws(() => parseOptions([...scope, "--recipient", "contact@example.invalid"]));
  assert.throws(() => parseOptions([...scope, "--action", "verify", "--invite-id", id]), /exact invite and provider/);
  assert.throws(() => parseOptions([...scope, "--provider-id", provider]), /exact invite and provider/);
  assert.deepEqual(reportEvidence(inspect, { ownerActive: true, invitations: [] }), { run, recipient, invitation: null });
  const row = { inviteId: id, approvedActor: true, syntheticRole: true, state: "accepted", attempts: 1, receiptCount: 1,
    accepted: false, revoked: false, leased: false, ciphertextPresent: false, providerId: provider, receiptId: receipt,
    receiptOutcome: "delivered", receiptAt: time, review: membership,
    rawPrivateData: "fixture credential should not enter QA output" };
  const exact = { ownerActive: true, invitations: [row] };
  assert.deepEqual(reportEvidence(verify, exact), {
    run, recipient, invitationId: id, state: "accepted", attempts: 1, providerId: provider, receiptCount: 1,
    receiptId: receipt, outcome: "delivered", deliveryAt: time, revoked: false, ciphertextPresent: false, leased: false
  });
  const queued = { ...row, state: "queued", attempts: 0, receiptCount: 0, ciphertextPresent: true, providerId: null,
    receiptId: null, receiptOutcome: null, receiptAt: null, review: null };
  assert.equal(reportEvidence(inspect, { ownerActive: true, invitations: [queued] }).state, "queued");
  assert.throws(() => reportEvidence(inspect, { ...exact, ownerActive: false }), /active staging Platform Owner/);
  assert.throws(() => reportEvidence(inspect, { ...exact, invitations: [row, row] }), /ambiguous/);
  for (const stale of [{ approvedActor: false }, { syntheticRole: false }, { accepted: true }]) {
    assert.throws(() => reportEvidence(verify, { ...exact, invitations: [{ ...row, ...stale }] }), /No matching direct/);
  }
  for (const mismatch of [{ inviteId: provider }, { providerId: id }, { receiptId: "msg_wrong" }]) {
    assert.throws(() => reportEvidence(verify, { ...exact, invitations: [{ ...row, ...mismatch }] }), /verification scope/);
  }
  for (const unsafe of [{ attempts: 2 }, { receiptCount: 2 }, { leased: true }, { ciphertextPresent: true },
    { receiptOutcome: "bounced" }, { review: { ...membership, deliveryStatus: null } }]) {
    assert.throws(() => reportEvidence(verify, { ...exact, invitations: [{ ...row, ...unsafe }] }), /one accepted send/);
  }
  assert.throws(() => reportEvidence({ ...verify, revoked: true }, exact), /verification scope/);
  const revoked = { ...exact, invitations: [{ ...row, revoked: true }] };
  assert.equal(reportEvidence({ ...verify, revoked: true }, revoked).revoked, true);

  const connection = { ...env, DATABASE_URL: "postgresql://postgres:fixture@db.eqhuiejxacgjmgrbubgw.supabase.co/postgres" };
  const read = readEvidence(verify, connection, (command, args, options) => {
    assert.equal(command, "psql");
    assert.deepEqual(args, ["-XqwAt", "-v", "ON_ERROR_STOP=1", "-v", "approved_owner=" + actor, "-v", "recipient=" + recipient]);
    assert.equal(options.env.PGSSLMODE, "verify-full");
    assert.equal(options.env.PGSSLROOTCERT, "/test/qa.crt");
    assert.match(options.env.PGOPTIONS, /read_only=on/);
    assert.match(options.input, /^begin read only;/);
    assert.match(options.input, /invitation_email_delivery_review\('platform', null, i.id\)/);
    assert.match(options.input, /rollback;\n$/);
    return { status: 0, stdout: JSON.stringify(exact) };
  });
  assert.deepEqual(read, exact);
  assert.throws(() => readEvidence(verify, { ...connection, SUPABASE_URL: connection.PRODUCTION_SUPABASE_URL },
    () => assert.fail("A production connection must abort before opening psql")), /isolated Teviq staging/);
  assert.throws(() => readEvidence(verify, connection, () => ({ status: 1, stderr: "fixture secret" })),
    { message: "The isolated Platform invitation evidence read did not complete." });
}

async function main() {
  verifySenderConfiguration();
  verifyPlatformInvitationEvidence();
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
