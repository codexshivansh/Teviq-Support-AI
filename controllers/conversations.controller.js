const { getBrandOrRespond } = require("./helpers/brandLookup");
const { isWorkspaceTeamMode } = require("../middleware/workspacePermission.middleware");
const { listConversations } = require("../services/conversations.service");

async function getConversations(req, res) {
  const brand = await getBrandOrRespond(req, res);
  if (!brand) return;

  const requestedDays = Number(req.query.days);
  const days = Number.isFinite(requestedDays) && requestedDays > 0
    ? Math.min(3650, requestedDays)
    : null;
  const channel = typeof req.query.channel === "string" && req.query.channel.trim()
    ? req.query.channel.trim().toLowerCase()
    : null;
  const teamMode = isWorkspaceTeamMode();
  const scope = teamMode ? req.query.scope ?? "all" : "all";
  const memberScope = typeof scope === "string" && /^member:[A-Za-z0-9_-]{1,200}$/.test(scope);
  if (!["all", "mine", "unassigned"].includes(scope) && !memberScope) {
    return res.status(400).json({ error: "invalid_conversation_scope" });
  }
  const conversations = await listConversations({
    brandId: teamMode ? req.params.brandId : brand.brandId, days, channel, scope,
    actorId: teamMode ? req.auth.userId : null
  });
  if (conversations === null) {
    return res.status(403).json({ error: "workspace_access_denied" });
  }

  return res.json({ ok: true, brandId: brand.brandId, days, channel, conversations });
}

module.exports = { getConversations };
