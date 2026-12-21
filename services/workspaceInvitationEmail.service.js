const { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } = require("node:crypto");
const { createClient } = require("@supabase/supabase-js");
const { sendTestEmail, ALERT_FROM } = require("./walletAlertEmail.service");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingDashboard = "https://teviq-support-ai-dashboard-git-staging-teviq-ai.vercel.app";
const stagingRecipient = /^(delivered|bounced|complained)(\+[a-z0-9-]{1,40})?@resend\.dev$/;
const WORKSPACE_INVITATION_SUBJECT = "Teviq Staging · Workspace invitation";
const PLATFORM_INVITATION_SUBJECT = "Teviq Staging · Platform staff invitation";

function invitationEmailConfiguration(env, domain) {
  if (env.NODE_ENV !== "staging") return { config: null, invalid: [] };

  const isPlatform = domain === "platform";
  const prefix = domain.toUpperCase();
  const enabled = `${prefix}_INVITATION_EMAIL_STAGING_ENABLED`;
  if (env[enabled] !== "true") return { config: null, invalid: [enabled] };

  const teamEnabled = `${prefix}_TEAM_STAGING_ENABLED`;
  const brandName = "WORKSPACE_INVITATION_EMAIL_STAGING_BRAND";
  const recipientName = `${prefix}_INVITATION_EMAIL_STAGING_TO`;
  const providerKeyName = `${prefix}_INVITATION_RESEND_API_KEY`;
  const encodedKeyName = `${prefix}_INVITATION_EMAIL_ENCRYPTION_KEY`;
  const brand = env[brandName];
  const recipient = env[recipientName];
  const providerKey = env[providerKeyName];
  const encodedKey = env[encodedKeyName] || "";
  const key = /^[A-Za-z0-9+/]{43}=$/.test(encodedKey) ? Buffer.from(encodedKey, "base64") : null;
  const invalid = [];
  if (env[teamEnabled] !== "true") invalid.push(teamEnabled);
  if (env.BILLING_TEST_ENABLED !== "true") invalid.push("BILLING_TEST_ENABLED");
  if (!isBillingTestDatabaseConfigured(env)) invalid.push("isolated Supabase binding");
  if (env.ISOLATED_TEST_DASHBOARD_URL !== stagingDashboard) invalid.push("ISOLATED_TEST_DASHBOARD_URL");
  if (!isPlatform && (!brand || brand === "teviq")) invalid.push(brandName);
  if (!stagingRecipient.test(recipient || "")) invalid.push(recipientName);
  if (!providerKey?.startsWith("re_")) invalid.push(providerKeyName);
  if (key?.length !== 32 || key.toString("base64") !== encodedKey) invalid.push(encodedKeyName);
  if (invalid.length) return { config: null, invalid };

  const invitationPath = isPlatform ? "/platform/team/invitation" : "/team/invitation";
  return {
    config: { ...(!isPlatform && { brand }), recipient, key, providerKey, invitationUrl: stagingDashboard + invitationPath },
    invalid
  };
}

function workspaceInvitationEmailConfig(env) {
  return invitationEmailConfiguration(env, "workspace").config;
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

function platformInvitationEmailConfig(env) {
  return invitationEmailConfiguration(env, "platform").config;
}

function createInvitationEmailWorker({ db, config, send = sendTestEmail, report = console.error }, domain) {
  const isPlatform = domain === "platform";
  const subject = isPlatform ? PLATFORM_INVITATION_SUBJECT : WORKSPACE_INVITATION_SUBJECT;
  const audience = isPlatform ? "the Teviq platform team" : "a Teviq workspace";
  let running = false;
  async function rpc(name, params) {
    const { data, error } = await db.rpc(name, params);
    if (error) throw new Error("Invitation delivery queue unavailable");
    return data;
  }

  async function deliver(invitationId, lease, scope) {
    const lookup = { p_id: invitationId, p_lease: lease };
    const payload = await rpc(`read_${domain}_invitation_email`, { ...lookup, ...scope });
    if (!payload) return;
    let code;
    try {
      code = decryptInvitationCode(payload.encryptedCode, payload.tokenHash, config.key);
    } catch {
      await rpc(`finish_${domain}_invitation_email`, { ...lookup, p_state: "needs_review", p_provider_id: null });
      return;
    }
    const result = await send({
      key: config.providerKey,
      idempotencyKey: `teviq-staging-${isPlatform ? "platform" : "team"}-invite/${invitationId}`,
      body: {
        from: ALERT_FROM,
        to: [config.recipient],
        subject,
        text: `You were invited to ${audience}. Sign in with the invited email and paste this code at ${config.invitationUrl}.

${code}

Invitation codes expire after 48 hours.`
      }
    });
    await rpc(`finish_${domain}_invitation_email`, {
      ...lookup, p_state: result.status, p_provider_id: result.providerId ?? null
    });
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      const scope = { p_recipient: config.recipient, ...(!isPlatform ? { p_brand: config.brand } : {}) };
      for (let index = 0; index < 5; index++) {
        const lease = randomUUID();
        const invitationId = await rpc(`claim_${domain}_invitation_email`, { ...scope, p_lease: lease });
        if (!invitationId) break;
        await deliver(invitationId, lease, scope);
      }
    } catch {
      report(`[${domain}-invitation-email] Delivery queue processing stopped. The lease will expire.`);
    } finally {
      running = false;
    }
  }

  return { drain };
}

function createWorkspaceInvitationEmailWorker(options) {
  return createInvitationEmailWorker(options, "workspace");
}

function createPlatformInvitationEmailWorker(options) {
  return createInvitationEmailWorker(options, "platform");
}

function startInvitationEmailWorker(env, domain, createWorker) {
  const { config, invalid } = invitationEmailConfiguration(env, domain);
  if (!config) {
    if (invalid.length) console.info(`[${domain}-invitation-email] Sender inactive. Check ${invalid.join(", ")}.`);
    return () => {};
  }
  console.info(`[${domain}-invitation-email] Sender configuration validated.`);
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(8000) }) }
  });
  const worker = createWorker({ db, config });
  void worker.drain();
  const timer = setInterval(() => void worker.drain(), 60000);
  timer.unref();
  return () => clearInterval(timer);
}

function startWorkspaceInvitationEmailWorker(env = process.env) {
  return startInvitationEmailWorker(env, "workspace", createWorkspaceInvitationEmailWorker);
}

function startPlatformInvitationEmailWorker(env = process.env) {
  return startInvitationEmailWorker(env, "platform", createPlatformInvitationEmailWorker);
}

module.exports = {
  WORKSPACE_INVITATION_SUBJECT, PLATFORM_INVITATION_SUBJECT,
  workspaceInvitationEmailConfig, platformInvitationEmailConfig, encryptInvitationCode,
  createWorkspaceInvitationEmailWorker, createPlatformInvitationEmailWorker,
  startWorkspaceInvitationEmailWorker, startPlatformInvitationEmailWorker
};
