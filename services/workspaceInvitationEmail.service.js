const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require("node:crypto");
const { createClient } = require("@supabase/supabase-js");
const { sendTestEmail, ALERT_FROM } = require("./walletAlertEmail.service");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingDashboard = "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app";
const stagingRecipient = /^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$/;

function workspaceInvitationEmailConfig(env) {
  const brand = env.WORKSPACE_INVITATION_EMAIL_STAGING_BRAND;
  const recipient = env.WORKSPACE_INVITATION_EMAIL_STAGING_TO;
  const providerKey = env.WORKSPACE_INVITATION_RESEND_API_KEY;
  const encodedKey = env.WORKSPACE_INVITATION_EMAIL_ENCRYPTION_KEY || "";
  if (env.NODE_ENV !== "staging" || env.WORKSPACE_INVITATION_EMAIL_STAGING_ENABLED !== "true" ||
      env.WORKSPACE_TEAM_STAGING_ENABLED !== "true" || env.BILLING_TEST_ENABLED !== "true" ||
      !isBillingTestDatabaseConfigured(env) || !brand || brand === "teviq" || !stagingRecipient.test(recipient || "") ||
      env.ISOLATED_TEST_DASHBOARD_URL !== stagingDashboard || !providerKey?.startsWith("re_") ||
      !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) return null;

  const key = Buffer.from(encodedKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== encodedKey) return null;
  return { brand, recipient, key, providerKey, invitationUrl: stagingDashboard + "/team/invitation" };
}

function encryptInvitationCode(code, tokenHash, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(tokenHash, "hex"));
  const encrypted = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
  return {
    version: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: encrypted.toString("base64")
  };
}

function decryptInvitationCode(envelope, tokenHash, key) {
  if (envelope?.version !== 1 || !/^[a-f0-9]{64}$/.test(tokenHash || "")) throw new Error("Invalid invitation envelope");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64"));
  decipher.setAAD(Buffer.from(tokenHash, "hex"));
  decipher.setAuthTag(Buffer.from(envelope.tag, "base64"));
  const code = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, "base64")), decipher.final()]).toString();
  if (!/^[A-Za-z0-9_-]{43}$/.test(code) || createHash("sha256").update(code).digest("hex") !== tokenHash) {
    throw new Error("Invalid invitation code");
  }
  return code;
}

function createWorkspaceInvitationEmailWorker({ db, config, send = sendTestEmail, report = console.error }) {
  let running = false;
  async function rpc(name, params) {
    const { data, error } = await db.rpc(name, params);
    if (error) throw new Error("Invitation delivery queue unavailable");
    return data;
  }

  async function deliver(invitationId, lease, scope) {
    const lookup = { p_id: invitationId, p_lease: lease };
    const payload = await rpc("read_workspace_invitation_email", { ...lookup, ...scope });
    if (!payload) return;
    let code;
    try {
      code = decryptInvitationCode(payload.encryptedCode, payload.tokenHash, config.key);
    } catch {
      await rpc("finish_workspace_invitation_email", { ...lookup, p_state: "needs_review", p_provider_id: null });
      return;
    }
    const result = await send({
      key: config.providerKey,
      idempotencyKey: `teviq-staging-team-invite/${invitationId}`,
      body: {
        from: ALERT_FROM,
        to: [config.recipient],
        subject: "Teviq Staging · Workspace invitation",
        text: `You were invited to a Teviq workspace. Sign in with the invited email and paste this code at ${config.invitationUrl}.

${code}

Invitation codes expire after 48 hours.`
      }
    });
    await rpc("finish_workspace_invitation_email", {
      ...lookup, p_state: result.status, p_provider_id: result.providerId ?? null
    });
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      const scope = { p_brand: config.brand, p_recipient: config.recipient };
      for (let index = 0; index < 5; index++) {
        const lease = randomUUID();
        const invitationId = await rpc("claim_workspace_invitation_email", { ...scope, p_lease: lease });
        if (!invitationId) break;
        await deliver(invitationId, lease, scope);
      }
    } catch {
      report("[workspace-invitation-email] Delivery queue processing stopped. The lease will expire.");
    } finally {
      running = false;
    }
  }

  return { drain };
}

function startWorkspaceInvitationEmailWorker(env = process.env) {
  const config = workspaceInvitationEmailConfig(env);
  if (!config) return () => {};
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const worker = createWorkspaceInvitationEmailWorker({ db, config });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 60000);
  timer.unref();
  return () => clearInterval(timer);
}

module.exports = { workspaceInvitationEmailConfig, encryptInvitationCode, createWorkspaceInvitationEmailWorker, startWorkspaceInvitationEmailWorker };
