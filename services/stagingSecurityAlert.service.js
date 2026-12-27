const { createHash, randomUUID, timingSafeEqual } = require("node:crypto");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const stagingService = "srv-dca78gu8bjmc7395jsd0";
const stagingDatabase = "https://eqhuiejxacgjmgrbubgw.supabase.co";
const cooldownMs = 15 * 60 * 1000;
const maximumProbeWindowMs = 90 * 60 * 1000;

function reviewedDestination(env) {
  if (env.STAGING_SECURITY_SENTRY_ENABLED !== "true" || env.NODE_ENV !== "staging" ||
    env.RENDER_SERVICE_ID !== stagingService || !/^[a-f0-9]{40}$/.test(env.RENDER_GIT_COMMIT || "") ||
    !isBillingTestDatabaseConfigured(env)) return null;

  try {
    if (new URL(env.SUPABASE_URL).origin !== stagingDatabase) return null;
    const dsn = new URL(env.STAGING_SECURITY_SENTRY_DSN);
    if (dsn.protocol !== "https:" || !/^o[0-9]+\.ingest(?:\.(?:us|de))?\.sentry\.io$/.test(dsn.host) ||
      !/^\/[0-9]+$/.test(dsn.pathname) || !/^[a-f0-9]{32}$/.test(dsn.username) ||
      dsn.password || dsn.search || dsn.hash ||
      `${dsn.origin}${dsn.pathname}` !== env.STAGING_SECURITY_SENTRY_REVIEWED_TARGET) return null;

    return { endpoint: `${dsn.origin}/api${dsn.pathname}/envelope/`, key: dsn.username };
  } catch {
    return null;
  }
}

function approvedProbeId(token, env, timestamp) {
  const expiresAt = Date.parse(env.STAGING_SECURITY_SENTRY_PROBE_EXPIRES_AT);
  const expectedHash = env.STAGING_SECURITY_SENTRY_PROBE_SHA256 || "";
  const probeId = env.STAGING_SECURITY_SENTRY_PROBE_ID || "";
  if (!/^[a-f0-9]{64}$/.test(expectedHash) || !/^[a-f0-9]{32}$/.test(probeId) ||
    !(expiresAt > timestamp && expiresAt - timestamp <= maximumProbeWindowMs) ||
    typeof token !== "string" || token.length > 256) return null;

  const actualHash = createHash("sha256").update(token).digest();
  return timingSafeEqual(actualHash, Buffer.from(expectedHash, "hex")) ? probeId : null;
}

function createStagingSecurityReporter({ env = process.env, request = fetch, now = Date.now } = {}) {
  let nextSendAt = 0;
  let submittedProbeId;

  return async function reportClerkVerificationFailure(token) {
    const timestamp = now();
    if (timestamp < nextSendAt) return { status: "throttled" };
    const destination = reviewedDestination(env);
    if (!destination) return { status: "disabled" };

    // The rejected bearer is used only to match the authorized synthetic probe.
    // The envelope is constructed independently from fixed fields and runtime metadata.
    const mode = env.STAGING_SECURITY_SENTRY_MODE;
    const probeId = mode === "probe" ? approvedProbeId(token, env, timestamp) : null;
    if (mode !== "monitor" && !probeId) return { status: "disabled" };
    if (probeId && probeId === submittedProbeId) return { status: "throttled" };

    nextSendAt = timestamp + cooldownMs;
    submittedProbeId = probeId;
    const eventId = probeId || randomUUID().replaceAll("-", "");
    const sentAt = new Date(timestamp).toISOString();
    const event = {
      event_id: eventId,
      timestamp: sentAt,
      platform: "node",
      level: "warning",
      environment: "staging",
      release: env.RENDER_GIT_COMMIT,
      message: "Clerk token verification failed in isolated staging",
      fingerprint: ["teviq-staging-clerk-verification-failure"],
      tags: { teviq_event: "staging_security_alert" }
    };
    const envelope = [{ event_id: eventId, sent_at: sentAt }, { type: "event" }, event]
      .map((part) => JSON.stringify(part)).join("\n");

    try {
      const response = await request(destination.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-sentry-envelope",
          "X-Sentry-Auth": `Sentry sentry_version=7, sentry_key=${destination.key}`
        },
        body: envelope,
        redirect: "error",
        signal: AbortSignal.timeout(3000)
      });
      const retryAfter = response.headers.get("Retry-After");
      if (response.status === 429 && retryAfter) {
        const delay = /^\d+$/.test(retryAfter) ? now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
        if (Number.isSafeInteger(delay)) nextSendAt = Math.max(nextSendAt, delay);
      }
      if (response.body) await response.body.cancel();
      return { status: response.ok ? "submitted" : "rejected", eventId };
    } catch {
      return { status: "unconfirmed", eventId };
    }
  };
}

const reportClerkVerificationFailure = createStagingSecurityReporter();

module.exports = { createStagingSecurityReporter, reportClerkVerificationFailure };
