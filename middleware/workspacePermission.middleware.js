const { createClient } = require("@supabase/supabase-js");
const { isBillingTestDatabaseConfigured } = require("../config/env");
const { requireBrandAccess } = require("./brandAccess.middleware");

const permissionRoles = new Map([
  ["conversation.list", new Set(["owner", "admin", "manager", "agent"])],
  ["conversation.reply", new Set(["owner", "admin", "manager", "agent"])],
  ["conversation.read", new Set(["owner", "admin", "manager"])],
  ["conversation.assign", new Set(["owner", "admin", "manager"])],
  ["conversation.handoff", new Set(["owner", "admin", "manager"])],
  ["subscription.entitlements", new Set(["owner", "admin", "manager", "agent", "viewer"])],
  ["channels.manage", new Set(["owner"])],
  ["channels.status", new Set(["owner", "admin", "manager", "agent"])],
  ["billing.owner", new Set(["owner"])],
  ["workspace.settings", new Set(["owner", "admin"])],
  ["knowledge.write", new Set(["owner", "admin"])]
]);

const operationalPermissions = new Set(["knowledge.write", "workspace.settings"]);
const delegableReads = new Set(["analytics.read", "knowledge.read"]);

function workspaceRoleAllows(permission, role) {
  return permissionRoles.get(permission)?.has(role) ?? false;
}

function isWorkspaceTeamMode(env = process.env) {
  return env.NODE_ENV !== "production" && env.WORKSPACE_TEAM_STAGING_ENABLED === "true";
}

function requireWorkspacePermission(permission, {
  env = process.env,
  connect = createClient,
  legacyAccess = requireBrandAccess,
  workspaceFrom = (req) => req.params.brandId,
  replyTarget
} = {}) {
  const allowedRoles = permissionRoles.get(permission);
  const delegableRead = delegableReads.has(permission);
  if (!allowedRoles && !delegableRead) throw new Error("Unknown workspace permission");

  return async function checkWorkspacePermission(req, res, next) {
    if (!isWorkspaceTeamMode(env)) {
      return legacyAccess(req, res, next);
    }

    res.set("Cache-Control", "private, no-store");
    const brandId = workspaceFrom(req);
    if (req.auth?.sessionType !== "clerk" || !req.auth.userId || typeof brandId !== "string" || !brandId) {
      return res.status(403).json({ error: "workspace_access_denied" });
    }
    if (!isBillingTestDatabaseConfigured(env, { allowLoopback: true }) || !env.SUPABASE_SERVICE_ROLE_KEY) {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }

    try {
      const db = connect(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
      if (delegableRead) {
        const { data, error } = await db.rpc("workspace_team_read_allowed", {
          p_brand_id: brandId, p_user_id: req.auth.userId, p_permission: permission
        });
        if (error) return res.status(503).json({ error: "workspace_access_unavailable" });
        if (data !== true) return res.status(403).json({ error: "workspace_access_denied" });
      } else {
        const roleRpc = operationalPermissions.has(permission) ? "workspace_team_operational_role" : "workspace_team_role";
        const { data: role, error } = await db.rpc(roleRpc, {
          p_user_id: req.auth.userId,
          p_brand_id: brandId
        });
        if (error) {
          return res.status(503).json({ error: "workspace_access_unavailable" });
        }
        if (!workspaceRoleAllows(permission, role)) {
          return res.status(403).json({ error: "workspace_access_denied" });
        }
        if (permission === "conversation.reply" && role === "agent") {
          const target = replyTarget?.(req);
          if (!target || typeof target.customerId !== "string" || !target.customerId || target.customerId.length > 200) {
            return res.status(403).json({ error: "workspace_access_denied" });
          }
          const assignment = await db.rpc("workspace_team_agent_assigned", {
            p_brand_id: brandId, p_channel: target.channel,
            p_customer_id: target.customerId, p_actor: req.auth.userId
          });
          if (assignment.error) {
            return res.status(503).json({ error: "workspace_access_unavailable" });
          }
          if (assignment.data !== true) {
            return res.status(403).json({ error: "workspace_access_denied" });
          }
        }
      }
    } catch {
      return res.status(503).json({ error: "workspace_access_unavailable" });
    }

    return next();
  };
}

module.exports = { requireWorkspacePermission, isWorkspaceTeamMode, workspaceRoleAllows };
