const { createClient } = require("@supabase/supabase-js");
const { getClerkClient } = require("../services/clerkMetadata.service");
const { isBillingTestDatabaseConfigured } = require("../config/env");

const platformRoles = new Set([
  "platform_owner",
  "cofounder_admin",
  "technical_admin",
  "operations_manager",
  "support_staff"
]);

function verifyPlatformSession({
  env = process.env,
  connect = createClient,
  loadSession = (sessionId) => getClerkClient().sessions.getSession(sessionId)
} = {}, requireMembership) {
  return async function verifyPlatformTeam(req, res, next) {
    res.set("Cache-Control", "private, no-store");
    if (env.NODE_ENV === "production" || env.PLATFORM_TEAM_STAGING_ENABLED !== "true") {
      return res.status(404).json({ error: "not_found" });
    }

    const { claims, userId, sessionId, sessionType } = req.auth || {};
    if (sessionType !== "clerk" || !userId || !sessionId || claims?.sub !== userId || claims?.sid !== sessionId
        || claims?.act || !env.ISOLATED_TEST_DASHBOARD_URL || claims?.azp !== env.ISOLATED_TEST_DASHBOARD_URL) {
      return res.status(403).json({ error: "platform_access_denied" });
    }

    const ages = claims.fva;
    if (!Array.isArray(ages) || ages.length !== 2 || ages.some(age => !Number.isSafeInteger(age) || age < 0)) {
      return res.status(403).json({ error: "platform_mfa_required" });
    }
    if (!isBillingTestDatabaseConfigured(env, { allowLoopback: true }) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }

    try {
      let role;
      if (requireMembership) {
        const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
        const { data, error } = await db.rpc("platform_team_role", { p_user_id: userId });
        if (error) return res.status(503).json({ error: "platform_access_unavailable" });
        if (!platformRoles.has(data)) return res.status(403).json({ error: "platform_access_denied" });
        role = data;
      }
      const session = await loadSession(sessionId);
      if (session?.status !== "active" || session.id !== sessionId || session.userId !== userId) {
        return res.status(403).json({ error: "platform_access_denied" });
      }
      if (requireMembership) req.platformTeamRole = role;
    } catch {
      return res.status(503).json({ error: "platform_access_unavailable" });
    }
    return next();
  };
}

function requirePlatformTeam(options) {
  return verifyPlatformSession(options, true);
}

function requirePlatformInvitee(options) {
  return verifyPlatformSession(options, false);
}

function requireRecentPlatformOwner(req, res, next) {
  if (req.platformTeamRole !== "platform_owner") {
    return res.status(403).json({ error: "platform_owner_required" });
  }
  return requireRecentPlatformMfa(req, res, next);
}

function requireRecentPlatformMfa(req, res, next) {
  const { fva, iat } = req.auth.claims;
  const elapsed = Date.now() / 1000 - iat;
  // Each fva value is rounded down to minutes in the signed session token.
  if (!Number.isSafeInteger(iat) || elapsed < -5 || !Array.isArray(fva) || fva.length !== 2
      || fva.some(age => !Number.isSafeInteger(age) || age < 0 || (age + 1) * 60 + Math.max(0, elapsed) > 600)) {
    return res.status(403).json({ error: "platform_reverification_required" });
  }
  return next();
}

function requirePlatformBillingAuthority({ legacyAccess, ...options }) {
  const env = options.env || process.env;
  const verify = requirePlatformTeam(options);
  return (req, res, next) => {
    if (env.PLATFORM_TEAM_STAGING_ENABLED !== "true") return legacyAccess(req, res, next);
    return verify(req, res, () => {
      if (req.platformTeamRole !== "platform_owner") {
        return res.status(403).json({ error: "platform_owner_required" });
      }
      if (req.method === "GET" || req.method === "HEAD") return next();
      return requireRecentPlatformMfa(req, res, next);
    });
  };
}

module.exports = { requirePlatformTeam, requirePlatformInvitee, requireRecentPlatformOwner, requireRecentPlatformMfa, requirePlatformBillingAuthority };
