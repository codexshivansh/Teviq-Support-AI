const { workspaceTransferEnabled } = require("../config/env");
const { getClerkClient } = require("../services/clerkMetadata.service");

function requireWorkspaceTransferSession({
  env = process.env,
  loadSession = sessionId => getClerkClient().sessions.getSession(sessionId)
} = {}) {
  return async function checkWorkspaceTransferSession(req, res, next) {
    if (!workspaceTransferEnabled(env, req.params?.brandId)) {
      return res.status(404).json({ error: "not_found" });
    }
    const { sessionType, sessionId, userId, claims } = req.auth || {};
    if (sessionType !== "clerk" || !sessionId || !userId || claims?.sub !== userId ||
        claims?.sid !== sessionId || claims?.act || !env.ISOLATED_TEST_DASHBOARD_URL ||
        claims?.azp !== env.ISOLATED_TEST_DASHBOARD_URL) {
      return res.status(403).json({ error: "workspace_transfer_session_required" });
    }

    const { fva, iat } = claims;
    const elapsed = Date.now() / 1000 - iat;
    if (!Number.isSafeInteger(iat) || elapsed < -5 || !Array.isArray(fva) || fva.length !== 2 ||
        !Number.isSafeInteger(fva[0]) || fva[0] < 0 || !Number.isSafeInteger(fva[1]) || fva[1] < -1) {
      return res.status(403).json({ error: "workspace_transfer_reverification_required" });
    }
    const strongestVerifiedAge = fva[1] >= 0 ? fva[1] : fva[0];
    if ((strongestVerifiedAge + 1) * 60 + Math.max(0, elapsed) > 600) {
      return res.status(403).json({ error: "workspace_transfer_reverification_required" });
    }

    try {
      const session = await loadSession(sessionId);
      if (session?.status !== "active" || session.id !== sessionId || session.userId !== userId) {
        return res.status(403).json({ error: "workspace_transfer_session_required" });
      }
    } catch {
      return res.status(503).json({ error: "workspace_transfer_session_unavailable" });
    }
    return next();
  };
}

module.exports = { requireWorkspaceTransferSession };
