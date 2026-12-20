const assert = require("node:assert/strict");
const { createWorkspaceMemberEmailWorker, workspaceMemberEmailConfig, MEMBER_EMAIL_EVENT_TAG } =
  require("../services/workspaceMemberEmail.service");

const env = {
  NODE_ENV: "staging",
  WORKSPACE_MEMBER_EMAIL_STAGING_ENABLED: "true",
  WORKSPACE_TEAM_STAGING_ENABLED: "true",
  BILLING_TEST_ENABLED: "true",
  WORKSPACE_MEMBER_EMAIL_STAGING_BRAND: "qa-team",
  WORKSPACE_MEMBER_EMAIL_STAGING_USER: "user_fixture",
  WORKSPACE_MEMBER_EMAIL_STAGING_TO: "delivered+team@resend.dev",
  WORKSPACE_INVITATION_RESEND_API_KEY: "re_fixture",
  SUPABASE_URL: "https://isolated.example.test",
  ISOLATED_TEST_SUPABASE_URL: "https://isolated.example.test",
  PRODUCTION_SUPABASE_URL: "https://production.example.test",
  SUPABASE_SERVICE_ROLE_KEY: "fixture",
  ISOLATED_TEST_DASHBOARD_URL: "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app",
  CLERK_SECRET_KEY: "sk_test_fixture"
};
const config = workspaceMemberEmailConfig(env);
assert.ok(config);
assert.equal(workspaceMemberEmailConfig({ ...env, NODE_ENV: "production" }), null);
assert.equal(workspaceMemberEmailConfig({ ...env, WORKSPACE_MEMBER_EMAIL_STAGING_ENABLED: "false" }), null);
assert.equal(workspaceMemberEmailConfig({ ...env, WORKSPACE_MEMBER_EMAIL_STAGING_TO: "person@example.test" }), null);
assert.equal(workspaceMemberEmailConfig({ ...env, SUPABASE_URL: env.PRODUCTION_SUPABASE_URL }), null);

async function main() {
  const calls = [];
  const sent = [];
  let verified = false;
  let event = null;
  let nextEvent = null;
  let currentNomination = true;
  let currentDowngrade = true;
  let currentCapacity = true;
  let recipientBound = true;
  const worker = createWorkspaceMemberEmailWorker({
    config,
    clerk: { users: { getUser: async id => ({
      id, primaryEmailAddressId: "primary", emailAddresses: [
        { id: "primary", emailAddress: config.recipient, verification: { status: verified ? "verified" : "unverified" } }
      ]
    }) } },
    db: { rpc: async (name, args) => {
      calls.push({ name, args });
      if (name === "confirm_workspace_transfer_email_lease") return { data: currentNomination };
      if (name === "confirm_workspace_downgrade_email_lease") return { data: currentDowngrade };
      if (name === "confirm_workspace_capacity_email_lease") return { data: currentCapacity };
      if (name === "bind_workspace_member_email_recipient") return { data: recipientBound };
      if (name !== "claim_workspace_member_email") return { data: true };
      const claimed = event;
      event = nextEvent;
      nextEvent = null;
      return { data: claimed };
    } },
    send: async message => {
      sent.push(message);
      return { status: "accepted", providerId: "0520c8fb-208d-4460-a204-53179f9c67a3" };
    },
    report: () => {}
  });

  await worker.drain();
  assert.equal(calls.length, 0);
  assert.equal(sent.length, 0);
  verified = true;
  event = { id: "0520c8fb-208d-4460-a204-53179f9c67a2", kind: "seat_limit_changed", recipient: "untrusted@example.test" };
  const id = event.id;
  await Promise.all([worker.drain(), worker.drain()]);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, [config.recipient]);
  assert.match(sent[0].body.text, /suspended after the plan changed/);
  assert.equal(sent[0].idempotencyKey, `teviq-staging-team-activity/${id}`);
  assert.deepEqual(sent[0].body.tags, [{ name: MEMBER_EMAIL_EVENT_TAG, value: id }]);
  assert.equal(calls[0].args.p_brand, config.brand);
  assert.equal(calls[0].args.p_recipient, config.userId);
  assert.deepEqual(calls[1], { name: "bind_workspace_member_email_recipient", args: {
    p_brand: config.brand, p_user: config.userId, p_id: id, p_lease: calls[0].args.p_lease, p_email: config.recipient
  } });
  assert.equal(calls[2].args.p_lease, calls[0].args.p_lease);
  assert.equal(calls[2].args.p_state, "accepted");
  const transferId = "0520c8fb-208d-4460-a204-53179f9c67a4";
  event = { id: transferId, kind: "ownership_transfer_received" };
  await worker.drain();
  assert.equal(sent.length, 2);
  assert.equal(sent[1].idempotencyKey, `teviq-staging-team-activity/${transferId}`);
  assert.match(sent[1].body.text, /nominated to become a workspace owner/);
  const transferCheck = calls.find(call => call.name === "confirm_workspace_transfer_email_lease");
  const transferFinish = calls.find(call => call.name === "finish_workspace_member_email" && call.args.p_id === transferId);
  assert.deepEqual(transferCheck.args, { p_brand: config.brand, p_recipient: config.userId,
    p_id: transferId, p_lease: transferFinish.args.p_lease });
  const staleTransfer = "0520c8fb-208d-4460-a204-53179f9c67a5";
  currentNomination = false;
  event = { id: staleTransfer, kind: "ownership_transfer_requested" };
  nextEvent = { id, kind: "membership_status_changed" };
  await worker.drain();
  assert.equal(sent.length, 3);
  assert.match(sent[2].body.text, /membership status changed/);
  assert.equal(calls.some(call => call.name === "finish_workspace_member_email" && call.args.p_id === staleTransfer), false);
  event = { id, kind: "unexpected" };
  await worker.drain();
  assert.equal(sent.length, 3);
  assert.equal(calls.at(-2).args.p_state, "needs_review");
  const downgradeId = "0520c8fb-208d-4460-a204-53179f9c67a6";
  event = { id: downgradeId, kind: "seat_downgrade_scheduled" };
  await worker.drain();
  assert.equal(sent.length, 4);
  assert.match(sent[3].body.text, /scheduled plan change reduces the number of team seats/);
  assert.equal(sent[3].idempotencyKey, `teviq-staging-team-activity/${downgradeId}`);
  const downgradeCheck = calls.find(call => call.name === "confirm_workspace_downgrade_email_lease");
  const downgradeFinish = calls.find(call => call.name === "finish_workspace_member_email" && call.args.p_id === downgradeId);
  assert.deepEqual(downgradeCheck.args, { p_brand: config.brand, p_recipient: config.userId,
    p_id: downgradeId, p_lease: downgradeFinish.args.p_lease });
  const staleDowngrade = "0520c8fb-208d-4460-a204-53179f9c67a7";
  currentDowngrade = false;
  event = { id: staleDowngrade, kind: "seat_downgrade_scheduled" };
  await worker.drain();
  assert.equal(sent.length, 4);
  assert.equal(calls.some(call => call.name === "finish_workspace_member_email" && call.args.p_id === staleDowngrade), false);
  const capacityId = "0520c8fb-208d-4460-a204-53179f9c67a8";
  event = { id: capacityId, kind: "seat_capacity_reached" };
  await worker.drain();
  assert.equal(sent.length, 5);
  assert.match(sent[4].body.text, /All team seats in your workspace are occupied or reserved/);
  assert.equal(sent[4].idempotencyKey, `teviq-staging-team-activity/${capacityId}`);
  const capacityCheck = calls.find(call => call.name === "confirm_workspace_capacity_email_lease");
  const capacityFinish = calls.find(call => call.name === "finish_workspace_member_email" && call.args.p_id === capacityId);
  assert.deepEqual(capacityCheck.args, { p_brand: config.brand, p_recipient: config.userId,
    p_id: capacityId, p_lease: capacityFinish.args.p_lease });
  const staleCapacityId = "0520c8fb-208d-4460-a204-53179f9c67a9";
  currentCapacity = false;
  event = { id: staleCapacityId, kind: "seat_capacity_reached" };
  await worker.drain();
  assert.equal(sent.length, 5);
  assert.ok(!calls.some(call => call.name === "finish_workspace_member_email" && call.args.p_id === staleCapacityId));
  recipientBound = false;
  event = { id, kind: "membership_status_changed" };
  await worker.drain();
  assert.equal(sent.length, 5, "a mismatched recipient cannot reuse the send");
  assert.equal(calls.at(-2).args.p_state, "needs_review");
  console.log("PASS staging member email gates, verified recipient, serialized drain, idempotency and redaction");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
