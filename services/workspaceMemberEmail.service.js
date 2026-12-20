const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { createClient } = require("@supabase/supabase-js");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { getClerkClient } = require("./clerkMetadata.service");
const { sendTestEmail, ALERT_FROM } = require("./walletAlertEmail.service");

const stagingDashboard = "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app";
const simulator = /^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$/;
const MEMBER_EMAIL_SUBJECT = "Teviq Staging · Workspace access update";
const MEMBER_EMAIL_EVENT_TAG = "teviq_workspace_event";
const summaries = {
  seat_limit_changed: "Your workspace membership was suspended after the plan changed.",
  seat_capacity_reached: "All team seats in your workspace are occupied or reserved. Review members and pending invitations in Workspace team settings.",
  seat_downgrade_scheduled: "Your scheduled plan change reduces the number of team seats. Review your retained members in Workspace team settings before the change takes effect.",
  membership_status_changed: "Your workspace membership status changed.",
  role_changed: "Your workspace role changed.",
  permission_changed: "Your workspace permissions changed.",
  ownership_transfer_requested: "You requested a workspace ownership transfer.",
  ownership_transfer_received: "You were nominated to become a workspace owner.",
  ownership_transfer_cancelled: "A workspace ownership transfer involving you was cancelled.",
  ownership_transfer_accepted: "A workspace ownership transfer involving you was accepted.",
  ownership_transfer_expired: "A workspace ownership transfer involving you expired.",
  invitation_accepted: "You accepted a Teviq workspace invitation.",
  invitee_joined: "A staff member accepted your Teviq workspace invitation.",
  invitation_revoked: "One of your Teviq workspace invitations was revoked.",
  invitation_expired: "One of your Teviq workspace invitations expired."
};
const confirmations = {
  ownership_transfer_requested: "confirm_workspace_transfer_email_lease",
  ownership_transfer_received: "confirm_workspace_transfer_email_lease",
  seat_capacity_reached: "confirm_workspace_capacity_email_lease",
  seat_downgrade_scheduled: "confirm_workspace_downgrade_email_lease"
};

function workspaceMemberEmailConfig(env) {
  const brand = env.WORKSPACE_MEMBER_EMAIL_STAGING_BRAND;
  const recipient = env.WORKSPACE_MEMBER_EMAIL_STAGING_TO;
  const userId = env.WORKSPACE_MEMBER_EMAIL_STAGING_USER;
  if (env.NODE_ENV !== "staging" || env.WORKSPACE_MEMBER_EMAIL_STAGING_ENABLED !== "true"
      || env.WORKSPACE_TEAM_STAGING_ENABLED !== "true" || env.BILLING_TEST_ENABLED !== "true"
      || !isBillingTestDatabaseConfigured(env) || !env.SUPABASE_SERVICE_ROLE_KEY
      || env.ISOLATED_TEST_DASHBOARD_URL !== stagingDashboard || !env.CLERK_SECRET_KEY?.startsWith("sk_test_")
      || !/^[a-zA-Z0-9_-]{1,200}$/.test(brand || "") || brand === "teviq"
      || !/^user_[A-Za-z0-9]+$/.test(userId || "") || !simulator.test(recipient || "")
      || !env.WORKSPACE_INVITATION_RESEND_API_KEY?.startsWith("re_")) return null;
  return { brand, recipient, userId, key: env.WORKSPACE_INVITATION_RESEND_API_KEY };
}

function createWorkspaceMemberEmailWorker({ db, clerk, config, send = sendTestEmail, report = console.error }) {
  let running = false;

  async function rpc(name, args) {
    const { data, error } = await db.rpc(name, args);
    if (error) throw new Error("Workspace member email queue unavailable");
    return data;
  }

  async function readRecipient() {
    const timeout = new AbortController();
    try {
      return await Promise.race([
        clerk.users.getUser(config.userId),
        delay(8000, null, { signal: timeout.signal, ref: false }).then(() => {
          throw new Error("Workspace member email identity lookup timed out");
        })
      ]);
    } finally {
      timeout.abort();
    }
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      const user = await readRecipient();
      const address = user?.emailAddresses?.find(item => item.id === user.primaryEmailAddressId);
      if (user?.id !== config.userId || user.banned || user.locked
          || address?.verification?.status !== "verified" || address.emailAddress !== config.recipient) return;

      for (let index = 0; index < 5; index++) {
        const lease = randomUUID();
        const event = await rpc("claim_workspace_member_email", {
          p_brand: config.brand, p_recipient: config.userId, p_lease: lease
        });
        if (!event) break;
        const summary = Object.hasOwn(summaries,event.kind) ? summaries[event.kind] : null;
        const bound = summary && await rpc("bind_workspace_member_email_recipient", {
          p_brand: config.brand, p_user: config.userId, p_id: event.id, p_lease: lease, p_email: config.recipient
        });
        if (bound && Object.hasOwn(confirmations, event.kind) &&
            !await rpc(confirmations[event.kind], {
              p_brand: config.brand, p_recipient: config.userId, p_id: event.id, p_lease: lease
            })) continue;
        const result = bound ? await send({
          key: config.key,
          idempotencyKey: `teviq-staging-team-activity/${event.id}`,
          body: {
            from: ALERT_FROM, to: [config.recipient], subject: MEMBER_EMAIL_SUBJECT,
            text: `${summary}\n\nSign in to review Team activity at ${stagingDashboard}/team/activity.`,
            tags: [{ name: MEMBER_EMAIL_EVENT_TAG, value: event.id }]
          }
        }) : { status: "needs_review" };
        const saved = await rpc("finish_workspace_member_email", {
          p_id: event.id, p_lease: lease, p_state: result.status, p_provider_id: result.providerId ?? null
        });
        if (!saved || result.status === "needs_review") report("[workspace-member-email] Delivery requires review.");
      }
    } catch {
      report("[workspace-member-email] Delivery processing stopped.");
    } finally {
      running = false;
    }
  }

  return { drain };
}

function startWorkspaceMemberEmailWorker(env = process.env) {
  const config = workspaceMemberEmailConfig(env);
  if (!config) return () => {};
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const worker = createWorkspaceMemberEmailWorker({ db, clerk: getClerkClient(), config });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 60000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { MEMBER_EMAIL_SUBJECT, MEMBER_EMAIL_EVENT_TAG, workspaceMemberEmailConfig,
  createWorkspaceMemberEmailWorker, startWorkspaceMemberEmailWorker };
